import { createReadStream } from "node:fs";
import { parse } from "csv-parse";
import { Adapter, AdapterConfig, SourceRecord } from "./base.js";
import { parseMap, recordFromObject } from "./record-mapping.js";

export class RawCsvAdapter extends Adapter {
  readonly name = "raw-csv";
  readonly defaultLane = "document" as const;

  constructor(cfg: AdapterConfig = {}) {
    super(cfg);
    if (!cfg.file) throw new Error("--file <path.csv> is required for the raw-csv adapter");
  }

  async count(): Promise<number> {
    let total = 0;
    for await (const _record of this.iterate()) total += 1;
    return total;
  }

  async *iterate(): AsyncIterable<SourceRecord> {
    const parser = createReadStream(this.cfg.file!).pipe(
      parse({ bom: true, columns: true, skip_empty_lines: true, trim: true }),
    );
    const map = parseMap(this.cfg.map);
    for await (const value of parser) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const record = recordFromObject(value as Record<string, unknown>, map, {
        source: "raw-csv",
        file: this.cfg.file!,
      });
      if (record) yield record;
    }
  }
}
