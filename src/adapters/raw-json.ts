import { promises as fs } from "node:fs";
import { Adapter, AdapterConfig, SourceRecord } from "./base.js";
import { parseMap, recordFromObject } from "./record-mapping.js";

const MAX_JSON_BYTES = 50 * 1024 * 1024;

export class RawJsonAdapter extends Adapter {
  readonly name = "raw-json";
  readonly defaultLane = "document" as const;

  constructor(cfg: AdapterConfig = {}) {
    super(cfg);
    if (!cfg.file) throw new Error("--file <path.json> is required for the raw-json adapter");
  }

  private async load(): Promise<Record<string, unknown>[]> {
    const stat = await fs.stat(this.cfg.file!);
    if (stat.size > MAX_JSON_BYTES) {
      throw new Error("JSON arrays are limited to 50 MB; convert larger exports to JSONL");
    }
    const parsed: unknown = JSON.parse(await fs.readFile(this.cfg.file!, "utf8"));
    if (!Array.isArray(parsed)) throw new Error("raw-json expects a top-level JSON array");
    return parsed.filter(
      (item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item),
    );
  }

  async count(): Promise<number> {
    return (await this.load()).length;
  }

  async *iterate(): AsyncIterable<SourceRecord> {
    const map = parseMap(this.cfg.map);
    for (const item of await this.load()) {
      const record = recordFromObject(item, map, { source: "raw-json", file: this.cfg.file! });
      if (record) yield record;
    }
  }
}
