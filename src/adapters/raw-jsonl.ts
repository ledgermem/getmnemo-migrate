import { createReadStream, promises as fs } from "node:fs";
import { createInterface } from "node:readline";
import { Adapter, AdapterConfig, SourceRecord } from "./base.js";
import { parseMap, recordFromObject, type FieldMap } from "./record-mapping.js";

export class RawJsonlAdapter extends Adapter {
  readonly name = "raw-jsonl";
  readonly defaultLane = "document" as const;

  private filePath: string;
  private map: FieldMap;

  constructor(cfg: AdapterConfig = {}) {
    super(cfg);
    if (!cfg.file) {
      throw new Error("--file <path.jsonl> is required for the raw-jsonl adapter");
    }
    this.filePath = cfg.file;
    this.map = parseMap(cfg.map);
  }

  async count(): Promise<number | null> {
    try {
      const data = await fs.readFile(this.filePath, "utf8");
      return data.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
    } catch {
      return null;
    }
  }

  async *iterate(): AsyncIterable<SourceRecord> {
    const stream = createReadStream(this.filePath, { encoding: "utf8" });
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    let lineNo = 0;
    for await (const line of rl) {
      lineNo += 1;
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(trimmed) as Record<string, unknown>;
      } catch (err) {
        await this.reportIssue({
          sourceId: `line:${lineNo}`,
          error: `Invalid JSON on line ${lineNo} of ${this.filePath}: ${(err as Error).message}`,
        });
        continue;
      }
      const record = recordFromObject(parsed, this.map, {
        source: "raw-jsonl",
        file: this.filePath,
      });
      if (record) yield record;
    }
  }
}
