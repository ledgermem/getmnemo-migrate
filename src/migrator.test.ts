import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Adapter, type SourceRecord } from "./adapters/base.js";
import {
  appendOutcome,
  appendProcessedId,
  listJobs,
  loadFailures,
  requestCancellation,
  writeJob,
} from "./lib/jobs.js";
import { migrate, planMigration, reconcileMigration } from "./lib/migrator.js";
import type {
  DestinationWriter,
  RemoteJob,
  WriteOptions,
  WriteResult,
} from "./lib/mnemo-writer.js";

class MockAdapter extends Adapter {
  readonly name = "mock";
  readonly defaultLane = "document" as const;

  constructor(private readonly records: SourceRecord[]) {
    super({ file: "fixture.jsonl" });
  }

  async count(): Promise<number> {
    return this.records.length;
  }

  async *iterate(): AsyncIterable<SourceRecord> {
    for (const record of this.records) yield record;
  }
}

class IssueAdapter extends MockAdapter {
  async *iterate(): AsyncIterable<SourceRecord> {
    yield { sourceId: "1", content: "valid" };
    await this.reportIssue({ sourceId: "line:2", error: "invalid JSON" });
    yield { sourceId: "3", content: "also valid" };
  }
}

class MockWriter implements DestinationWriter {
  readonly calls: Array<{ record: SourceRecord; options: WriteOptions }> = [];
  readonly remoteJobs = new Map<string, RemoteJob>();
  active = 0;
  maxActive = 0;
  failIds = new Set<string>();
  onWrite?: () => Promise<void>;

  async write(record: SourceRecord, options: WriteOptions): Promise<WriteResult> {
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      await new Promise((resolve) => setTimeout(resolve, 2));
      if (this.failIds.has(record.sourceId ?? "")) throw new Error("write failed");
      this.calls.push({ record, options });
      await this.onWrite?.();
      return {
        reused: record.sourceId === "2",
        remoteJobIds: options.lane === "document" ? [`job_${record.sourceId}`] : [],
      };
    } finally {
      this.active -= 1;
    }
  }

  async getJobs(ids: string[]): Promise<RemoteJob[]> {
    return ids.map((id) => this.remoteJobs.get(id) ?? { id, status: "pending" });
  }
}

const RECORDS: SourceRecord[] = [
  { sourceId: "1", content: "first memory", metadata: { tag: "a" } },
  { sourceId: "2", content: "second memory", metadata: { tag: "b" } },
  { sourceId: "3", content: "third memory", metadata: { tag: "c" } },
];

function options(lane: "memory" | "document" = "document") {
  return {
    concurrency: 2,
    lane,
    containerTag: "customer-import",
    adapterConfig: { file: "fixture.jsonl" },
  };
}

let testDirectory: string;

beforeEach(async () => {
  testDirectory = await fs.mkdtemp(join(tmpdir(), "getmnemo-migrate-"));
  process.env.GETMNEMO_MIGRATION_DIR = testDirectory;
});

afterEach(async () => {
  delete process.env.GETMNEMO_MIGRATION_DIR;
  await fs.rm(testDirectory, { recursive: true, force: true });
});

describe("planMigration", () => {
  it("returns the total and sample without writing", async () => {
    const plan = await planMigration(new MockAdapter(RECORDS), 2);
    expect(plan.total).toBe(3);
    expect(plan.sample.map((record) => record.content)).toEqual(["first memory", "second memory"]);
  });
});

describe("migrate", () => {
  it("keeps concurrency bounded and preserves record context", async () => {
    const writer = new MockWriter();
    const job = await migrate(new MockAdapter(RECORDS), writer, options());

    expect(writer.maxActive).toBe(2);
    expect(writer.calls).toHaveLength(3);
    expect(writer.calls[0]?.options.containerTag).toBe("customer-import");
    expect(writer.calls.find((call) => call.record.sourceId === "1")?.record.metadata).toEqual({ tag: "a" });
    expect(job.status).toBe("submitted");
    expect(job.written).toBe(3);
    expect(job.reused).toBe(1);
    expect(job.remotePending).toBe(3);
  });

  it("routes mapped records to their own destination containers", async () => {
    const writer = new MockWriter();
    const records: SourceRecord[] = [
      { sourceId: "1", content: "First", containerTag: "customer:one" },
      { sourceId: "2", content: "Second", containerTag: "customer:two" },
    ];

    await migrate(new MockAdapter(records), writer, options("memory"));

    expect(writer.calls.map((call) => call.options.containerTag)).toEqual([
      "customer:one",
      "customer:two",
    ]);
  });

  it("journals malformed source records without stopping valid writes", async () => {
    const writer = new MockWriter();
    const job = await migrate(new IssueAdapter([]), writer, options("memory"));

    expect(job.written).toBe(2);
    expect(job.failed).toBe(1);
    expect(job.status).toBe("completed_with_errors");
    await expect(loadFailures(job.id)).resolves.toEqual([
      expect.objectContaining({ sourceId: "line:2", kind: "source", error: "invalid JSON" }),
    ]);
  });

  it("can create a new job that writes only selected failed source ids", async () => {
    const writer = new MockWriter();
    const job = await migrate(new MockAdapter(RECORDS), writer, {
      ...options("memory"),
      includeSourceIds: new Set(["2"]),
      retryOf: "mig_original",
    });

    expect(writer.calls.map((call) => call.record.sourceId)).toEqual(["2"]);
    expect(job.retryOf).toBe("mig_original");
  });

  it("resumes by retrying only unresolved records", async () => {
    const firstWriter = new MockWriter();
    firstWriter.failIds.add("2");
    const first = await migrate(new MockAdapter(RECORDS), firstWriter, options("memory"));
    expect(first.status).toBe("completed_with_errors");
    expect(first.failed).toBe(1);

    const resumedWriter = new MockWriter();
    const resumed = await migrate(new MockAdapter(RECORDS), resumedWriter, {
      ...options("memory"),
      resumeJobId: first.id,
    });
    expect(resumedWriter.calls.map((call) => call.record.sourceId)).toEqual(["2"]);
    expect(resumed.status).toBe("completed");
    expect(resumed.written).toBe(3);
    expect(resumed.failed).toBe(0);
  });

  it("rebuilds stale job counters from durable outcomes before resuming", async () => {
    const writer = new MockWriter();
    const stale = await migrate(new MockAdapter(RECORDS.slice(0, 1)), writer, options("memory"));
    await writeJob({ ...stale, status: "paused", written: 0, reused: 0, failed: 0 });
    await appendOutcome(stale.id, {
      sourceId: "1",
      outcome: "success",
      reused: false,
      remoteJobIds: [],
      occurredAt: new Date().toISOString(),
    });

    const resumedWriter = new MockWriter();
    const resumed = await migrate(new MockAdapter(RECORDS), resumedWriter, {
      ...options("memory"),
      resumeJobId: stale.id,
    });

    expect(resumedWriter.calls.map((call) => call.record.sourceId)).toEqual(["2", "3"]);
    expect(resumed.written).toBe(3);
    expect(resumed.failed).toBe(0);
  });

  it("preserves legacy counters across multiple resumes after adopting outcomes", async () => {
    const jobId = "mig_legacy_resume";
    await writeJob({
      id: jobId,
      source: "mock",
      lane: "memory",
      containerTag: "customer-import",
      adapterConfig: { file: "fixture.jsonl" },
      status: "paused",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      total: 4,
      written: 2,
      reused: 1,
      failed: 0,
      remoteCompleted: 0,
      remoteFailed: 0,
      remotePending: 0,
    });
    await appendProcessedId(jobId, "1");
    await appendProcessedId(jobId, "2");

    const records = [
      ...RECORDS,
      { sourceId: "4", content: "fourth memory" },
    ];
    const firstWriter = new MockWriter();
    firstWriter.onWrite = async () => {
      await requestCancellation(jobId);
    };
    const paused = await migrate(new MockAdapter(records), firstWriter, {
      ...options("memory"),
      concurrency: 1,
      resumeJobId: jobId,
    });
    expect(paused.status).toBe("paused");
    expect(paused.written).toBe(3);

    const resumedWriter = new MockWriter();
    const completed = await migrate(new MockAdapter(records), resumedWriter, {
      ...options("memory"),
      concurrency: 1,
      resumeJobId: jobId,
    });

    expect(resumedWriter.calls.map((call) => call.record.sourceId)).toEqual(["4"]);
    expect(completed.written).toBe(4);
    expect(completed.reused).toBe(1);
  });

  it("pauses after the current bounded batch when cancellation is requested", async () => {
    const writer = new MockWriter();
    let requested = false;
    writer.onWrite = async () => {
      if (requested) return;
      requested = true;
      const [job] = await listJobs();
      if (!job) throw new Error("migration job was not persisted");
      await requestCancellation(job.id);
    };

    const job = await migrate(new MockAdapter(RECORDS), writer, { ...options(), concurrency: 1 });
    expect(job.status).toBe("paused");
    expect(job.written).toBe(1);
  });

  it("reconciles every submitted remote job into a final report", async () => {
    const writer = new MockWriter();
    const submitted = await migrate(new MockAdapter(RECORDS), writer, options());
    writer.remoteJobs.set("job_1", { id: "job_1", status: "completed" });
    writer.remoteJobs.set("job_2", { id: "job_2", status: "failed", error: { message: "bad input" } });
    writer.remoteJobs.set("job_3", { id: "job_3", status: "completed" });

    const reconciled = await reconcileMigration(writer, submitted, 100);
    expect(reconciled.status).toBe("completed_with_errors");
    expect(reconciled.remoteCompleted).toBe(2);
    expect(reconciled.remoteFailed).toBe(1);
    expect(reconciled.remotePending).toBe(0);
  });
});
