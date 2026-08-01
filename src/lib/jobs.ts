import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { AdapterConfig, ImportLane } from "../adapters/index.js";
import { migrationDirectoryFromEnv } from "./environment.js";

export type JobStatus =
  | "running"
  | "submitted"
  | "completed"
  | "completed_with_errors"
  | "failed"
  | "paused";

export interface JobState {
  id: string;
  source: string;
  lane: ImportLane;
  containerTag: string;
  adapterConfig: AdapterConfig;
  status: JobStatus;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  total?: number | null;
  written: number;
  reused: number;
  failed: number;
  remoteCompleted: number;
  remoteFailed: number;
  remotePending: number;
  /** Counters retained when a pre-0.3 job adopts the outcome journal. */
  legacyOutcomeBaseline?: {
    written: number;
    reused: number;
  };
  /** Backward compatibility with jobs written by 0.1.0. */
  processedIds?: string[];
  lastError?: string;
  retryOf?: string;
}

export interface FailedRecord {
  sourceId: string;
  error: string;
  occurredAt: string;
  kind?: "source" | "write";
  retryable?: boolean;
}

export type MigrationOutcome =
  | {
      sourceId: string;
      outcome: "success";
      reused: boolean;
      remoteJobIds: string[];
      occurredAt: string;
    }
  | {
      sourceId: string;
      outcome: "failure";
      kind: "source" | "write";
      error: string;
      retryable: boolean;
      occurredAt: string;
    };

function resolveJobsDir(): string {
  return migrationDirectoryFromEnv() ?? join(homedir(), ".getmnemo", "migrations");
}

export function jobsDir(): string {
  return resolveJobsDir();
}

export function jobPath(id: string): string {
  return join(resolveJobsDir(), `${id}.json`);
}

function artifactPath(id: string, suffix: string): string {
  return join(resolveJobsDir(), `${id}.${suffix}`);
}

export function newJobId(): string {
  return `mig_${randomUUID()}`;
}

export async function readJob(id: string): Promise<JobState> {
  const raw = await fs.readFile(jobPath(id), "utf8");
  return JSON.parse(raw) as JobState;
}

export async function writeJob(state: JobState): Promise<void> {
  const path = jobPath(state.id);
  await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const next: JobState = { ...state, updatedAt: new Date().toISOString() };
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  await fs.rename(tmp, path);
}

async function appendLine(path: string, line: string): Promise<void> {
  await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await fs.appendFile(path, line + "\n", { mode: 0o600 });
}

async function appendDurableLine(path: string, line: string): Promise<void> {
  await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const handle = await fs.open(path, "a", 0o600);
  try {
    await handle.writeFile(line + "\n");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function loadOutcomes(jobId: string): Promise<MigrationOutcome[]> {
  try {
    const raw = await fs.readFile(artifactPath(jobId, "outcomes.jsonl"), "utf8");
    const lines = raw.split("\n");
    const outcomes: MigrationOutcome[] = [];
    for (const [index, line] of lines.entries()) {
      if (!line) continue;
      try {
        outcomes.push(JSON.parse(line) as MigrationOutcome);
      } catch (error) {
        const isTornFinalLine = index === lines.length - 1 && !raw.endsWith("\n");
        if (isTornFinalLine) break;
        throw error;
      }
    }
    return outcomes;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export async function appendOutcome(
  jobId: string,
  outcome: MigrationOutcome,
): Promise<void> {
  await appendDurableLine(
    artifactPath(jobId, "outcomes.jsonl"),
    JSON.stringify(outcome),
  );
}

export async function loadOutcomeState(
  jobId: string,
): Promise<Map<string, MigrationOutcome>> {
  const latest = new Map<string, MigrationOutcome>();
  for (const outcome of await loadOutcomes(jobId)) {
    latest.set(outcome.sourceId, outcome);
  }
  return latest;
}

export async function appendProcessedId(jobId: string, sourceId: string): Promise<void> {
  await appendLine(artifactPath(jobId, "processed"), sourceId);
}

export async function loadProcessedIds(jobId: string, legacy: string[] = []): Promise<Set<string>> {
  const processed = new Set(legacy);
  try {
    const raw = await fs.readFile(artifactPath(jobId, "processed"), "utf8");
    for (const sourceId of raw.split("\n").filter(Boolean)) processed.add(sourceId);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  for (const [sourceId, outcome] of await loadOutcomeState(jobId)) {
    if (outcome.outcome === "success") processed.add(sourceId);
    else processed.delete(sourceId);
  }
  return processed;
}

export async function appendRemoteJob(jobId: string, remoteJobId: string): Promise<void> {
  await appendLine(artifactPath(jobId, "remote-jobs"), remoteJobId);
}

export async function loadRemoteJobs(jobId: string): Promise<string[]> {
  const remoteJobs = new Set<string>();
  try {
    const raw = await fs.readFile(artifactPath(jobId, "remote-jobs"), "utf8");
    for (const jobId of raw.split("\n").filter(Boolean)) remoteJobs.add(jobId);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  for (const outcome of (await loadOutcomeState(jobId)).values()) {
    if (outcome.outcome !== "success") continue;
    for (const remoteJobId of outcome.remoteJobIds) remoteJobs.add(remoteJobId);
  }
  return [...remoteJobs];
}

export async function appendFailure(jobId: string, failure: FailedRecord): Promise<void> {
  await appendLine(artifactPath(jobId, "failures.jsonl"), JSON.stringify(failure));
}

export async function loadFailures(jobId: string): Promise<FailedRecord[]> {
  const latest = new Map<string, FailedRecord>();
  try {
    const raw = await fs.readFile(artifactPath(jobId, "failures.jsonl"), "utf8");
    const failures = raw
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as FailedRecord);
    for (const failure of failures) latest.set(failure.sourceId, failure);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  for (const [sourceId, outcome] of await loadOutcomeState(jobId)) {
    if (outcome.outcome === "success") {
      latest.delete(sourceId);
    } else {
      latest.set(sourceId, {
        sourceId,
        error: outcome.error,
        occurredAt: outcome.occurredAt,
        kind: outcome.kind,
        retryable: outcome.retryable,
      });
    }
  }
  return [...latest.values()];
}

export async function requestCancellation(jobId: string): Promise<void> {
  await fs.writeFile(artifactPath(jobId, "cancel"), `${new Date().toISOString()}\n`, { mode: 0o600 });
}

export async function clearCancellation(jobId: string): Promise<void> {
  try {
    await fs.unlink(artifactPath(jobId, "cancel"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function cancellationRequested(jobId: string): Promise<boolean> {
  try {
    await fs.access(artifactPath(jobId, "cancel"));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function acquireSourceLock(lockKey: string): Promise<() => Promise<void>> {
  const safe = createHash("sha256").update(lockKey).digest("hex").slice(0, 16);
  const directory = resolveJobsDir();
  const lockPath = join(directory, `${safe}.lock`);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await fs.open(lockPath, "wx", 0o600);
      await handle.writeFile(`${process.pid}\n`);
      await handle.close();
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const owner = Number.parseInt(await fs.readFile(lockPath, "utf8"), 10);
      let ownerIsAlive = Number.isInteger(owner) && owner > 0;
      if (ownerIsAlive) {
        try {
          process.kill(owner, 0);
        } catch (probeError) {
          ownerIsAlive = (probeError as NodeJS.ErrnoException).code === "EPERM";
        }
      }
      if (ownerIsAlive || attempt > 0) {
        throw new Error(`another migration is already running for this source (${lockPath})`);
      }
      await fs.unlink(lockPath);
    }
  }

  return async () => {
    try {
      await fs.unlink(lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  };
}

export async function listJobs(): Promise<JobState[]> {
  const directory = resolveJobsDir();
  try {
    const files = await fs.readdir(directory);
    const jobs = await Promise.all(
      files
        .filter((file) => /^mig_.+\.json$/.test(file))
        .map(async (file) => JSON.parse(await fs.readFile(join(directory, file), "utf8")) as JobState),
    );
    return jobs.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
