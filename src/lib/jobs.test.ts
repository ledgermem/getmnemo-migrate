import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  appendOutcome,
  jobsDir,
  loadFailures,
  loadProcessedIds,
  loadRemoteJobs,
} from "./jobs.js";

let testDirectory: string;

beforeEach(async () => {
  testDirectory = await fs.mkdtemp(join(tmpdir(), "getmnemo-outcomes-"));
  process.env.GETMNEMO_MIGRATION_DIR = testDirectory;
});

afterEach(async () => {
  delete process.env.GETMNEMO_MIGRATION_DIR;
  await fs.rm(testDirectory, { recursive: true, force: true });
});

describe("migration outcome journal", () => {
  it("records one durable success containing its processed id and remote jobs", async () => {
    await appendOutcome("mig_test", {
      sourceId: "record-1",
      outcome: "success",
      reused: false,
      remoteJobIds: ["job-1", "job-2"],
      occurredAt: "2026-08-01T00:00:00.000Z",
    });

    await expect(loadProcessedIds("mig_test")).resolves.toEqual(new Set(["record-1"]));
    await expect(loadRemoteJobs("mig_test")).resolves.toEqual(["job-1", "job-2"]);
  });

  it("returns only the latest unresolved failure for each source record", async () => {
    await appendOutcome("mig_test", {
      sourceId: "fixed-record",
      outcome: "failure",
      kind: "write",
      error: "temporary failure",
      retryable: true,
      occurredAt: "2026-08-01T00:00:00.000Z",
    });
    await appendOutcome("mig_test", {
      sourceId: "fixed-record",
      outcome: "success",
      reused: true,
      remoteJobIds: [],
      occurredAt: "2026-08-01T00:01:00.000Z",
    });
    await appendOutcome("mig_test", {
      sourceId: "still-broken",
      outcome: "failure",
      kind: "write",
      error: "invalid record",
      retryable: false,
      occurredAt: "2026-08-01T00:02:00.000Z",
    });

    await expect(loadFailures("mig_test")).resolves.toEqual([
      expect.objectContaining({
        sourceId: "still-broken",
        error: "invalid record",
        retryable: false,
      }),
    ]);
  });

  it("ignores a torn final journal line after a process crash", async () => {
    await appendOutcome("mig_test", {
      sourceId: "record-1",
      outcome: "success",
      reused: false,
      remoteJobIds: ["job-1"],
      occurredAt: "2026-08-01T00:00:00.000Z",
    });
    await fs.appendFile(join(jobsDir(), "mig_test.outcomes.jsonl"), '{"sourceId":"torn"');

    await expect(loadProcessedIds("mig_test")).resolves.toEqual(new Set(["record-1"]));
    await expect(loadRemoteJobs("mig_test")).resolves.toEqual(["job-1"]);
  });
});
