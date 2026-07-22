import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DirectoryAdapter } from "./directory.js";
import { RawCsvAdapter } from "./raw-csv.js";
import { RawJsonAdapter } from "./raw-json.js";
import { RawJsonlAdapter } from "./raw-jsonl.js";

async function collect(adapter: { iterate(): AsyncIterable<unknown> }): Promise<unknown[]> {
  const records: unknown[] = [];
  for await (const record of adapter.iterate()) records.push(record);
  return records;
}

let directory: string;

beforeEach(async () => {
  directory = await fs.mkdtemp(join(tmpdir(), "getmnemo-adapters-"));
});

afterEach(async () => {
  await fs.rm(directory, { recursive: true, force: true });
});

describe("file adapters", () => {
  it("parses quoted multiline CSV and applies field mapping", async () => {
    const file = join(directory, "contacts.csv");
    await fs.writeFile(file, 'record_id,notes,company\n1,"First line\nsecond line",Acme\n2,Hello,Globex\n');
    const adapter = new RawCsvAdapter({ file, map: "content=notes,id=record_id,company=company" });

    expect(await adapter.count()).toBe(2);
    expect(await collect(adapter)).toEqual([
      {
        sourceId: "1",
        content: "First line\nsecond line",
        contentType: undefined,
        metadata: { source: "raw-csv", file, company: "Acme" },
      },
      {
        sourceId: "2",
        content: "Hello",
        contentType: undefined,
        metadata: { source: "raw-csv", file, company: "Globex" },
      },
    ]);
  });

  it("parses a JSON array with dotted mappings", async () => {
    const file = join(directory, "export.json");
    await fs.writeFile(
      file,
      JSON.stringify([{ key: 7, payload: { body: "Customer history" }, kind: "crm" }]),
    );
    const adapter = new RawJsonAdapter({
      file,
      map: "content=payload.body,id=key,contentType=kind",
    });

    expect(await collect(adapter)).toEqual([
      {
        sourceId: "7",
        content: "Customer history",
        contentType: "crm",
        metadata: { source: "raw-json", file },
      },
    ]);
  });

  it("walks supported directory files in deterministic order", async () => {
    await fs.mkdir(join(directory, "nested"));
    await fs.writeFile(join(directory, "b.txt"), "Second document");
    await fs.writeFile(join(directory, "a.md"), "# First document");
    await fs.writeFile(join(directory, "ignored.pdf"), "not imported");
    await fs.writeFile(join(directory, "nested", "c.jsonl"), '{"id":"3","content":"Third"}\n');
    const adapter = new DirectoryAdapter({ file: directory });

    const records = await collect(adapter) as Array<{ sourceId?: string }>;
    expect(records.map((record) => record.sourceId)).toEqual([
      "a.md:a.md",
      "b.txt:b.txt",
      "nested/c.jsonl:3",
    ]);
    expect(await adapter.count()).toBe(3);
  });

  it("can serialize a complete exported record without custom preprocessing", async () => {
    const file = join(directory, "hubspot.csv");
    await fs.writeFile(file, "Record ID,Company,Status\n101,Acme,Customer\n");
    const adapter = new RawCsvAdapter({ file, map: "content=*,id=Record ID" });

    const records = await collect(adapter) as Array<{ sourceId?: string; content: string }>;
    expect(records[0]?.sourceId).toBe("101");
    expect(JSON.parse(records[0]?.content ?? "{}")).toEqual({
      "Record ID": "101",
      Company: "Acme",
      Status: "Customer",
    });
  });

  it("maps each record to its own destination container", async () => {
    const file = join(directory, "customers.csv");
    await fs.writeFile(file, "id,notes,customer\n1,Alpha note,customer:alpha\n");
    const adapter = new RawCsvAdapter({
      file,
      map: "content=notes,id=id,container=customer",
    });

    await expect(collect(adapter)).resolves.toEqual([
      {
        sourceId: "1",
        content: "Alpha note",
        contentType: undefined,
        containerTag: "customer:alpha",
        metadata: { source: "raw-csv", file },
      },
    ]);
  });

  it("reports malformed JSONL records and continues with valid records", async () => {
    const file = join(directory, "mixed.jsonl");
    await fs.writeFile(
      file,
      '{"id":"1","content":"first"}\nnot-json\n{"id":"3","content":"third"}\n',
    );
    const adapter = new RawJsonlAdapter({ file });
    const issues: Array<{ sourceId: string; error: string }> = [];
    adapter.setIssueHandler((issue) => issues.push(issue));

    const records = await collect(adapter) as Array<{ sourceId?: string }>;

    expect(records.map((record) => record.sourceId)).toEqual(["1", "3"]);
    expect(issues).toEqual([
      {
        sourceId: "line:2",
        error: expect.stringContaining("Invalid JSON on line 2"),
      },
    ]);
  });
});
