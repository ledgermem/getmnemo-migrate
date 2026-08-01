import type { Adapter, AdapterConfig, ImportLane, SourceRecord } from "../adapters/index.js";
import {
  acquireSourceLock,
  appendOutcome,
  cancellationRequested,
  clearCancellation,
  loadOutcomeState,
  loadProcessedIds,
  loadRemoteJobs,
  newJobId,
  readJob,
  writeJob,
  type JobState,
  type MigrationOutcome,
} from "./jobs.js";
import type { DestinationWriter } from "./mnemo-writer.js";
import { sourceIdentity } from "./mnemo-writer.js";

export interface MigrateOptions {
  concurrency?: number;
  resumeJobId?: string;
  lane: ImportLane;
  containerTag: string;
  adapterConfig: AdapterConfig;
  includeSourceIds?: Set<string>;
  retryOf?: string;
  onProgress?: (state: { written: number; reused: number; failed: number; total: number | null }) => void;
}

export interface PlanResult {
  total: number | null;
  sample: SourceRecord[];
}

type RecordOutcome =
  | { kind: "success"; sourceId: string; reused: boolean; remoteJobIds: string[] }
  | { kind: "failure"; sourceId: string; error: string; retryable: boolean };

function errorIsRetryable(error: Error): boolean {
  const value = (error as Error & { retryable?: unknown }).retryable;
  return typeof value === "boolean" ? value : true;
}

export async function planMigration(adapter: Adapter, sampleSize = 5): Promise<PlanResult> {
  const total = await adapter.count();
  const sample: SourceRecord[] = [];
  for await (const record of adapter.iterate()) {
    sample.push(record);
    if (sample.length >= sampleSize) break;
  }
  return { total, sample };
}

async function processBatch(
  records: SourceRecord[],
  adapter: Adapter,
  writer: DestinationWriter,
  options: MigrateOptions,
): Promise<RecordOutcome[]> {
  if (writer.writeBatch) {
    const inputs = records.map((record) => ({
      record,
      options: {
        lane: options.lane,
        source: adapter.name,
        containerTag: record.containerTag ?? options.containerTag,
      },
    }));
    const results = await writer.writeBatch(inputs);
    return records.map((record, index): RecordOutcome => {
      const sourceId = sourceIdentity(record);
      const result = results[index];
      if (!result) {
        return {
          kind: "failure",
          sourceId,
          error: "batch writer omitted a result",
          retryable: false,
        };
      }
      if (result instanceof Error) {
        return {
          kind: "failure",
          sourceId,
          error: result.message,
          retryable: errorIsRetryable(result),
        };
      }
      return { kind: "success", sourceId, ...result };
    });
  }
  return Promise.all(
    records.map(async (record): Promise<RecordOutcome> => {
      const sourceId = sourceIdentity(record);
      try {
        const result = await writer.write(record, {
          lane: options.lane,
          source: adapter.name,
          containerTag: record.containerTag ?? options.containerTag,
        });
        return { kind: "success", sourceId, ...result };
      } catch (error) {
        return {
          kind: "failure",
          sourceId,
          error: error instanceof Error ? error.message : String(error),
          retryable: error instanceof Error ? errorIsRetryable(error) : true,
        };
      }
    }),
  );
}

function newState(adapter: Adapter, options: MigrateOptions, total: number | null): JobState {
  return {
    id: newJobId(),
    source: adapter.name,
    lane: options.lane,
    containerTag: options.containerTag,
    adapterConfig: options.adapterConfig,
    status: "running",
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    total,
    written: 0,
    reused: 0,
    failed: 0,
    remoteCompleted: 0,
    remoteFailed: 0,
    remotePending: 0,
    ...(options.retryOf ? { retryOf: options.retryOf } : {}),
  };
}

export async function migrate(
  adapter: Adapter,
  writer: DestinationWriter,
  options: MigrateOptions,
): Promise<JobState> {
  const requestedConcurrency = options.concurrency ?? 5;
  const concurrency = Number.isFinite(requestedConcurrency)
    ? Math.max(1, Math.min(25, Math.floor(requestedConcurrency)))
    : 5;
  let state = options.resumeJobId
    ? await readJob(options.resumeJobId)
    : newState(adapter, options, await adapter.count());

  if (options.resumeJobId) {
    if (state.source !== adapter.name) throw new Error("resume source does not match the original job");
    if (state.lane !== options.lane) throw new Error("resume lane does not match the original job");
    if (state.containerTag !== options.containerTag) {
      throw new Error("resume container does not match the original job");
    }
    state.status = "running";
    state.finishedAt = undefined;
    state.failed = 0;
    state.lastError = undefined;
  }

  const lockKey = [adapter.name, options.containerTag, options.adapterConfig.file ?? "remote"].join(":");
  const releaseLock = await acquireSourceLock(lockKey);
  await clearCancellation(state.id);
  const outcomeState = await loadOutcomeState(state.id);
  const remoteJobs = new Set(await loadRemoteJobs(state.id));
  const seen = await loadProcessedIds(state.id, state.processedIds ?? []);
  if (
    options.resumeJobId &&
    !state.legacyOutcomeBaseline &&
    outcomeState.size === 0 &&
    seen.size > 0
  ) {
    state.legacyOutcomeBaseline = {
      written: state.written,
      reused: state.reused,
    };
  }
  if (outcomeState.size > 0) {
    const latest = [...outcomeState.values()];
    state.written = (state.legacyOutcomeBaseline?.written ?? 0) + latest.filter(
      (outcome) => outcome.outcome === "success",
    ).length;
    state.reused = (state.legacyOutcomeBaseline?.reused ?? 0) + latest.filter(
      (outcome) => outcome.outcome === "success" && outcome.reused,
    ).length;
    state.failed = latest.filter((outcome) => outcome.outcome === "failure").length;
    state.remotePending = Math.max(
      0,
      remoteJobs.size - state.remoteCompleted - state.remoteFailed,
    );
  }
  await writeJob(state);

  const recordOutcome = async (outcome: MigrationOutcome): Promise<void> => {
    const previous = outcomeState.get(outcome.sourceId);
    await appendOutcome(state.id, outcome);

    if (previous?.outcome === "success") {
      state.written -= 1;
      if (previous.reused) state.reused -= 1;
      for (const remoteJobId of previous.remoteJobIds) remoteJobs.delete(remoteJobId);
    } else if (previous?.outcome === "failure") {
      state.failed -= 1;
    }

    outcomeState.set(outcome.sourceId, outcome);
    if (outcome.outcome === "success") {
      state.written += 1;
      if (outcome.reused) state.reused += 1;
      for (const remoteJobId of outcome.remoteJobIds) remoteJobs.add(remoteJobId);
    } else {
      state.failed += 1;
      state.lastError = outcome.error;
    }
    state.remotePending = Math.max(
      0,
      remoteJobs.size - state.remoteCompleted - state.remoteFailed,
    );
  };

  adapter.setIssueHandler(async (issue) => {
    await recordOutcome({
      sourceId: issue.sourceId,
      outcome: "failure",
      kind: "source",
      error: issue.error,
      retryable: false,
      occurredAt: new Date().toISOString(),
    });
    options.onProgress?.({
      written: state.written,
      reused: state.reused,
      failed: state.failed,
      total: state.total ?? null,
    });
  });

  let batch: SourceRecord[] = [];

  const commitBatch = async (): Promise<void> => {
    if (batch.length === 0) return;
    const outcomes = await processBatch(batch, adapter, writer, options);
    batch = [];
    for (const outcome of outcomes) {
      if (outcome.kind === "success") {
        await recordOutcome({
          sourceId: outcome.sourceId,
          outcome: "success",
          reused: outcome.reused,
          remoteJobIds: outcome.remoteJobIds,
          occurredAt: new Date().toISOString(),
        });
        seen.add(outcome.sourceId);
      } else {
        await recordOutcome({
          sourceId: outcome.sourceId,
          outcome: "failure",
          error: outcome.error,
          kind: "write",
          retryable: outcome.retryable,
          occurredAt: new Date().toISOString(),
        });
      }
      options.onProgress?.({
        written: state.written,
        reused: state.reused,
        failed: state.failed,
        total: state.total ?? null,
      });
    }
    await writeJob(state);
  };

  try {
    for await (const record of adapter.iterate()) {
      if (await cancellationRequested(state.id)) {
        await commitBatch();
        state.status = "paused";
        await writeJob(state);
        return state;
      }
      const id = sourceIdentity(record);
      if (options.includeSourceIds && !options.includeSourceIds.has(id)) continue;
      if (seen.has(id)) continue;
      batch.push(record);
      if (batch.length >= concurrency) await commitBatch();
    }
    await commitBatch();
    state.status = options.lane === "document" ? "submitted" : state.failed > 0 ? "completed_with_errors" : "completed";
    state.finishedAt = new Date().toISOString();
    await writeJob(state);
    return state;
  } catch (error) {
    state.status = "failed";
    state.finishedAt = new Date().toISOString();
    state.lastError = error instanceof Error ? error.message : String(error);
    await writeJob(state);
    throw error;
  } finally {
    await releaseLock();
  }
}

export async function reconcileMigration(
  writer: DestinationWriter,
  input: JobState,
  timeoutMs: number,
): Promise<JobState> {
  const state = { ...input };
  const pending = new Set(await loadRemoteJobs(state.id));
  const deadline = Date.now() + timeoutMs;
  let completed = 0;
  let failed = 0;

  while (pending.size > 0 && Date.now() < deadline) {
    const ids = [...pending];
    for (let offset = 0; offset < ids.length; offset += 50) {
      const jobs = await writer.getJobs(ids.slice(offset, offset + 50));
      for (const job of jobs) {
        if (job.status === "completed") {
          pending.delete(job.id);
          completed += 1;
        } else if (job.status === "failed") {
          pending.delete(job.id);
          failed += 1;
          state.lastError = job.error?.message ?? `ingestion job ${job.id} failed`;
        }
      }
    }
    state.remoteCompleted = completed;
    state.remoteFailed = failed;
    state.remotePending = pending.size;
    await writeJob(state);
    if (pending.size > 0) await new Promise((resolve) => setTimeout(resolve, 2_000));
  }

  state.remoteCompleted = completed;
  state.remoteFailed = failed;
  state.remotePending = pending.size;
  if (pending.size === 0) {
    state.status = state.failed + failed > 0 ? "completed_with_errors" : "completed";
    state.finishedAt = new Date().toISOString();
  } else {
    state.status = "submitted";
  }
  await writeJob(state);
  return state;
}
