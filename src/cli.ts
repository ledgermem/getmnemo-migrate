#!/usr/bin/env node
import { Command, Option } from "commander";
import { realpathSync } from "node:fs";
import { promises as fs } from "node:fs";
import { fileURLToPath } from "node:url";
import cliProgress from "cli-progress";
import kleur from "kleur";
import ora from "ora";
import {
  ADAPTER_NAMES,
  createAdapter,
  type AdapterConfig,
  type ImportLane,
} from "./adapters/index.js";
import {
  listJobs,
  loadFailures,
  readJob,
  requestCancellation,
  writeJob,
  type JobState,
} from "./lib/jobs.js";
import { migrate, planMigration, reconcileMigration } from "./lib/migrator.js";
import { MnemoWriter } from "./lib/mnemo-writer.js";
import { verifyRetrieval, type VerificationQuestion } from "./lib/verification.js";

const VERSION = "0.2.0";

interface CommonAdapterOpts {
  file?: string;
  map?: string;
  user?: string;
  baseUrl?: string;
  pageSize?: string;
  sourceContainer?: string;
  json?: boolean;
}

interface RunOpts extends CommonAdapterOpts {
  concurrency?: string;
  lane?: string;
  container?: string;
  wait: boolean;
  waitTimeout?: string;
}

function parsePositiveInt(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`${name} must be a positive integer`);
  return parsed;
}

function buildAdapterConfig(opts: CommonAdapterOpts): AdapterConfig {
  return {
    ...(opts.file !== undefined ? { file: opts.file } : {}),
    ...(opts.map !== undefined ? { map: opts.map } : {}),
    ...(opts.user !== undefined ? { user: opts.user } : {}),
    ...(opts.baseUrl !== undefined ? { baseUrl: opts.baseUrl } : {}),
    ...(opts.pageSize !== undefined
      ? { pageSize: parsePositiveInt(opts.pageSize, 100, "--page-size") }
      : {}),
    ...(opts.sourceContainer !== undefined
      ? { sourceContainers: opts.sourceContainer.split(",").map((value) => value.trim()).filter(Boolean) }
      : {}),
  };
}

function mergeAdapterConfig(saved: AdapterConfig, opts: CommonAdapterOpts): AdapterConfig {
  return { ...saved, ...buildAdapterConfig(opts) };
}

function parseLane(value: string | undefined, fallback: ImportLane): ImportLane {
  const lane = value ?? fallback;
  if (lane !== "memory" && lane !== "document") {
    throw new Error('--lane must be either "memory" or "document"');
  }
  return lane;
}

function requireContainer(value: string | undefined): string {
  const container = value ?? process.env.GETMNEMO_CONTAINER_TAG;
  if (!container) throw new Error("--container or GETMNEMO_CONTAINER_TAG is required");
  return container;
}

function getWriter(): MnemoWriter {
  const apiKey = process.env.GETMNEMO_API_KEY;
  const workspaceId = process.env.GETMNEMO_WORKSPACE_ID;
  if (!apiKey || !workspaceId) {
    throw new Error("GETMNEMO_API_KEY and GETMNEMO_WORKSPACE_ID must be set");
  }
  return new MnemoWriter({
    apiKey,
    workspaceId,
    apiUrl: process.env.GETMNEMO_API_URL,
  });
}

function addAdapterOptions(command: Command, includeDefaults: boolean): Command {
  command
    .option("--file <path>", "source file or directory")
    .option("--map <spec>", "field mapping such as content=body,id=record_id")
    .option("--user <id>", "source user id (required by some providers)")
    .option("--base-url <url>", "override provider base URL")
    .option("--source-container <tags>", "comma-separated source containers")
    .option(
      "--page-size <n>",
      "source page-size hint",
      includeDefaults ? "100" : undefined,
    )
    .option("--json", "print a machine-readable JSON report");
  return command;
}

function addRunOptions(command: Command, includeDefaults: boolean): Command {
  addAdapterOptions(command, includeDefaults)
    .option("--concurrency <n>", "maximum concurrent writes", includeDefaults ? "5" : undefined)
    .option("--container <tag>", "destination container tag")
    .addOption(new Option("--lane <lane>", "memory or document").choices(["memory", "document"]))
    .option("--no-wait", "return after document jobs are accepted")
    .option("--wait-timeout <seconds>", "maximum ingestion wait", includeDefaults ? "86400" : undefined);
  return command;
}

function startProgress(source: string, total: number | null): cliProgress.SingleBar {
  const bar = new cliProgress.SingleBar(
    {
      format: `${kleur.cyan("import")} ${source} |{bar}| {value}/{total} handled ({failed} failed) | ETA: {eta_formatted}`,
      hideCursor: true,
    },
    cliProgress.Presets.shades_classic,
  );
  bar.start(total ?? 0, 0, { failed: 0 });
  return bar;
}

function printSummary(state: JobState, json = false): void {
  if (json) {
    process.stdout.write(`${JSON.stringify({ schemaVersion: "getmnemo-migrate.report.v1", job: state }, null, 2)}\n`);
    return;
  }
  process.stdout.write(
    `\n${kleur.green("✓")} job ${kleur.bold(state.id)}: ${state.status}\n` +
      `  records written: ${state.written}\n` +
      `  records reused:  ${state.reused}\n` +
      `  write failures:  ${state.failed}\n` +
      `  jobs completed:  ${state.remoteCompleted}\n` +
      `  jobs failed:     ${state.remoteFailed}\n` +
      `  jobs pending:    ${state.remotePending}\n`,
  );
}

export function buildCli(): Command {
  const program = new Command();
  program
    .name("getmnemo-migrate")
    .description(`${kleur.cyan("Mnemo migrate")} — import external memories and customer exports.`)
    .version(VERSION, "-v, --version")
    .showHelpAfterError("(add --help for additional information)");

  const from = program.command("from <source>").description(`import from ${ADAPTER_NAMES.join(", ")}`);
  addRunOptions(from, true).action(async (source: string, opts: RunOpts) => {
    const adapterConfig = buildAdapterConfig(opts);
    const adapter = createAdapter(source, adapterConfig);
    const lane = parseLane(opts.lane, adapter.defaultLane);
    const containerTag = requireContainer(opts.container);
    const writer = getWriter();
    const total = await adapter.count();
    const bar = opts.json ? null : startProgress(source, total);
    let state = await migrate(adapter, writer, {
      concurrency: parsePositiveInt(opts.concurrency, 5, "--concurrency"),
      lane,
      containerTag,
      adapterConfig,
      onProgress: (progress) => {
        if (!bar) return;
        if (progress.total !== null && bar.getTotal() !== progress.total) bar.setTotal(progress.total);
        bar.update(progress.written + progress.failed, { failed: progress.failed });
      },
    });
    bar?.stop();
    if (lane === "document" && opts.wait && state.status !== "paused") {
      state = await reconcileMigration(
        writer,
        state,
        parsePositiveInt(opts.waitTimeout, 86_400, "--wait-timeout") * 1000,
      );
    }
    printSummary(state, opts.json);
  });

  const plan = program.command("plan").description("preview an import without writing");
  const planFrom = plan.command("from <source>").description("count and sample source records");
  addAdapterOptions(planFrom, true)
    .option("--sample <n>", "sample size", "5")
    .action(async (source: string, opts: CommonAdapterOpts & { sample?: string }) => {
      const adapter = createAdapter(source, buildAdapterConfig(opts));
      const spinner = opts.json ? null : ora(`Inspecting ${source}...`).start();
      const result = await planMigration(adapter, parsePositiveInt(opts.sample, 5, "--sample"));
      spinner?.stop();
      if (opts.json) {
        process.stdout.write(`${JSON.stringify({ schemaVersion: "getmnemo-migrate.plan.v1", source, lane: adapter.defaultLane, ...result }, null, 2)}\n`);
        return;
      }
      process.stdout.write(`${kleur.cyan("source:")} ${source}\n`);
      process.stdout.write(`${kleur.cyan("lane:")}   ${adapter.defaultLane}\n`);
      process.stdout.write(`${kleur.cyan("total:")}  ${result.total ?? "unknown"}\n`);
      process.stdout.write(`${kleur.cyan("sample:")}\n`);
      for (const record of result.sample) {
        const preview = record.content.length > 120 ? `${record.content.slice(0, 119)}…` : record.content;
        process.stdout.write(`  - ${kleur.dim(record.sourceId ?? "content hash")}  ${preview}\n`);
      }
    });

  const resume = program.command("resume <jobId>").description("resume an interrupted or paused import");
  addRunOptions(resume, false).action(async (jobId: string, opts: RunOpts) => {
    const existing = await readJob(jobId);
    const adapterConfig = mergeAdapterConfig(existing.adapterConfig, opts);
    const adapter = createAdapter(existing.source, adapterConfig);
    const lane = parseLane(opts.lane, existing.lane);
    const containerTag = opts.container ?? existing.containerTag;
    const writer = getWriter();
    const bar = opts.json ? null : startProgress(existing.source, existing.total ?? null);
    bar?.update(existing.written + existing.failed, { failed: existing.failed });
    let state = await migrate(adapter, writer, {
      concurrency: parsePositiveInt(opts.concurrency, 5, "--concurrency"),
      resumeJobId: jobId,
      lane,
      containerTag,
      adapterConfig,
      onProgress: (progress) =>
        bar?.update(progress.written + progress.failed, { failed: progress.failed }),
    });
    bar?.stop();
    if (lane === "document" && opts.wait && state.status !== "paused") {
      state = await reconcileMigration(
        writer,
        state,
        parsePositiveInt(opts.waitTimeout, 86_400, "--wait-timeout") * 1000,
      );
    }
    printSummary(state, opts.json);
  });

  program
    .command("reconcile <jobId>")
    .description("refresh all remote ingestion jobs and print the completion report")
    .option("--wait-timeout <seconds>", "maximum wait", "86400")
    .option("--json", "print a machine-readable JSON report")
    .action(async (jobId: string, opts: { waitTimeout: string; json?: boolean }) => {
      const state = await reconcileMigration(
        getWriter(),
        await readJob(jobId),
        parsePositiveInt(opts.waitTimeout, 86_400, "--wait-timeout") * 1000,
      );
      printSummary(state, opts.json);
    });

  program
    .command("status [jobId]")
    .description("show one import report or list recent imports")
    .option("--json", "print a machine-readable JSON report")
    .action(async (jobId: string | undefined, opts: { json?: boolean }) => {
      if (jobId) {
        const job = await readJob(jobId);
        process.stdout.write(`${JSON.stringify(opts.json ? { schemaVersion: "getmnemo-migrate.report.v1", job } : job, null, 2)}\n`);
        return;
      }
      const jobs = await listJobs();
      if (opts.json) {
        process.stdout.write(`${JSON.stringify({ schemaVersion: "getmnemo-migrate.jobs.v1", jobs: jobs.slice(0, 20) }, null, 2)}\n`);
        return;
      }
      if (jobs.length === 0) process.stdout.write("No migration jobs yet.\n");
      for (const job of jobs.slice(0, 20)) {
        process.stdout.write(
          `${job.id}  ${job.status.padEnd(22)} ${job.source.padEnd(12)} ${job.written}/${job.total ?? "?"} written\n`,
        );
      }
    });

  const retry = program.command("retry-failed <jobId>").description("retry only failed writes as a new job");
  addRunOptions(retry, false).action(async (jobId: string, opts: RunOpts) => {
    const original = await readJob(jobId);
    const failures = await loadFailures(jobId);
    const sourceIds = new Set(
      failures.filter((failure) => failure.kind !== "source").map((failure) => failure.sourceId),
    );
    if (sourceIds.size === 0) throw new Error(`job ${jobId} has no failed writes to retry`);
    const adapterConfig = mergeAdapterConfig(original.adapterConfig, opts);
    const adapter = createAdapter(original.source, adapterConfig);
    const writer = getWriter();
    let state = await migrate(adapter, writer, {
      concurrency: parsePositiveInt(opts.concurrency, 5, "--concurrency"),
      lane: original.lane,
      containerTag: opts.container ?? original.containerTag,
      adapterConfig,
      includeSourceIds: sourceIds,
      retryOf: original.id,
    });
    if (original.lane === "document" && opts.wait) {
      state = await reconcileMigration(
        writer,
        state,
        parsePositiveInt(opts.waitTimeout, 86_400, "--wait-timeout") * 1000,
      );
    }
    printSummary(state, opts.json);
  });

  program
    .command("verify <jobId>")
    .description("run retrieval questions against an imported container")
    .requiredOption("--questions <path>", "JSON verification questions")
    .option("--container <tag>", "override the job container")
    .option("--json", "print a machine-readable JSON report")
    .action(async (jobId: string, opts: { questions: string; container?: string; json?: boolean }) => {
      const job = await readJob(jobId);
      const parsed: unknown = JSON.parse(await fs.readFile(opts.questions, "utf8"));
      if (!Array.isArray(parsed) || parsed.length === 0) {
        throw new Error("--questions must contain a non-empty JSON array");
      }
      const questions = parsed as VerificationQuestion[];
      for (const [index, item] of questions.entries()) {
        if (!item || typeof item.question !== "string" || !Array.isArray(item.expect) ||
          !item.expect.every((value) => typeof value === "string")) {
          throw new Error(`invalid verification question at index ${index}`);
        }
      }
      const report = await verifyRetrieval(getWriter(), opts.container ?? job.containerTag, questions);
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      if (report.failed > 0) process.exitCode = 2;
    });

  program
    .command("cancel <jobId>")
    .description("request a running import to pause after its current bounded batch")
    .option("--json", "print a machine-readable JSON report")
    .action(async (jobId: string, opts: { json?: boolean }) => {
      const state = await readJob(jobId);
      if (["completed", "completed_with_errors", "failed"].includes(state.status)) {
        throw new Error(`job ${jobId} is already ${state.status}`);
      }
      await requestCancellation(jobId);
      state.status = "paused";
      await writeJob(state);
      process.stdout.write(opts.json
        ? `${JSON.stringify({ schemaVersion: "getmnemo-migrate.cancel.v1", jobId, status: "paused" })}\n`
        : `${kleur.yellow("!")} pause requested for ${jobId}\n`);
    });

  return program;
}

async function main(): Promise<void> {
  try {
    await buildCli().parseAsync(process.argv);
  } catch (error) {
    process.stderr.write(kleur.red(`error: ${error instanceof Error ? error.message : String(error)}\n`));
    process.exitCode = 1;
  }
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) void main();
