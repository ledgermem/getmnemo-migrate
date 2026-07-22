#!/usr/bin/env node
import { Command, Option } from "commander";
import { realpathSync } from "node:fs";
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
  readJob,
  requestCancellation,
  writeJob,
  type JobState,
} from "./lib/jobs.js";
import { migrate, planMigration, reconcileMigration } from "./lib/migrator.js";
import { MnemoWriter } from "./lib/mnemo-writer.js";

const VERSION = "0.1.1";

interface CommonAdapterOpts {
  file?: string;
  map?: string;
  user?: string;
  baseUrl?: string;
  pageSize?: string;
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
    .option(
      "--page-size <n>",
      "source page-size hint",
      includeDefaults ? "100" : undefined,
    );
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

function printSummary(state: JobState): void {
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
    const bar = startProgress(source, total);
    let state = await migrate(adapter, writer, {
      concurrency: parsePositiveInt(opts.concurrency, 5, "--concurrency"),
      lane,
      containerTag,
      adapterConfig,
      onProgress: (progress) => {
        if (progress.total !== null && bar.getTotal() !== progress.total) bar.setTotal(progress.total);
        bar.update(progress.written + progress.failed, { failed: progress.failed });
      },
    });
    bar.stop();
    if (lane === "document" && opts.wait && state.status !== "paused") {
      state = await reconcileMigration(
        writer,
        state,
        parsePositiveInt(opts.waitTimeout, 86_400, "--wait-timeout") * 1000,
      );
    }
    printSummary(state);
  });

  const plan = program.command("plan").description("preview an import without writing");
  const planFrom = plan.command("from <source>").description("count and sample source records");
  addAdapterOptions(planFrom, true)
    .option("--sample <n>", "sample size", "5")
    .action(async (source: string, opts: CommonAdapterOpts & { sample?: string }) => {
      const adapter = createAdapter(source, buildAdapterConfig(opts));
      const spinner = ora(`Inspecting ${source}...`).start();
      const result = await planMigration(adapter, parsePositiveInt(opts.sample, 5, "--sample"));
      spinner.stop();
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
    const bar = startProgress(existing.source, existing.total ?? null);
    bar.update(existing.written + existing.failed, { failed: existing.failed });
    let state = await migrate(adapter, writer, {
      concurrency: parsePositiveInt(opts.concurrency, 5, "--concurrency"),
      resumeJobId: jobId,
      lane,
      containerTag,
      adapterConfig,
      onProgress: (progress) =>
        bar.update(progress.written + progress.failed, { failed: progress.failed }),
    });
    bar.stop();
    if (lane === "document" && opts.wait && state.status !== "paused") {
      state = await reconcileMigration(
        writer,
        state,
        parsePositiveInt(opts.waitTimeout, 86_400, "--wait-timeout") * 1000,
      );
    }
    printSummary(state);
  });

  program
    .command("reconcile <jobId>")
    .description("refresh all remote ingestion jobs and print the completion report")
    .option("--wait-timeout <seconds>", "maximum wait", "86400")
    .action(async (jobId: string, opts: { waitTimeout: string }) => {
      const state = await reconcileMigration(
        getWriter(),
        await readJob(jobId),
        parsePositiveInt(opts.waitTimeout, 86_400, "--wait-timeout") * 1000,
      );
      printSummary(state);
    });

  program
    .command("status [jobId]")
    .description("show one import report or list recent imports")
    .action(async (jobId?: string) => {
      if (jobId) {
        process.stdout.write(`${JSON.stringify(await readJob(jobId), null, 2)}\n`);
        return;
      }
      const jobs = await listJobs();
      if (jobs.length === 0) process.stdout.write("No migration jobs yet.\n");
      for (const job of jobs.slice(0, 20)) {
        process.stdout.write(
          `${job.id}  ${job.status.padEnd(22)} ${job.source.padEnd(12)} ${job.written}/${job.total ?? "?"} written\n`,
        );
      }
    });

  program
    .command("cancel <jobId>")
    .description("request a running import to pause after its current bounded batch")
    .action(async (jobId: string) => {
      const state = await readJob(jobId);
      if (["completed", "completed_with_errors", "failed"].includes(state.status)) {
        throw new Error(`job ${jobId} is already ${state.status}`);
      }
      await requestCancellation(jobId);
      state.status = "paused";
      await writeJob(state);
      process.stdout.write(`${kleur.yellow("!")} pause requested for ${jobId}\n`);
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
