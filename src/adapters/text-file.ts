import { promises as fs } from "node:fs";
import { basename, extname } from "node:path";
import { Adapter, AdapterConfig, SourceRecord } from "./base.js";

export class TextFileAdapter extends Adapter {
  readonly name = "text-file";
  readonly defaultLane = "document" as const;

  constructor(cfg: AdapterConfig = {}) {
    super(cfg);
    if (!cfg.file) throw new Error("--file <path> is required for the text-file adapter");
  }

  async count(): Promise<number> {
    return 1;
  }

  async *iterate(): AsyncIterable<SourceRecord> {
    const content = await fs.readFile(this.cfg.file!, "utf8");
    if (!content.trim()) return;
    const extension = extname(this.cfg.file!).toLowerCase();
    yield {
      sourceId: basename(this.cfg.file!),
      content,
      contentType: extension === ".md" ? "markdown" : "text",
      metadata: { source: "text-file", file: this.cfg.file! },
    };
  }
}
