import { promises as fs } from "node:fs";
import { extname, relative, resolve } from "node:path";
import { Adapter, AdapterConfig, SourceRecord } from "./base.js";
import { RawCsvAdapter } from "./raw-csv.js";
import { RawJsonAdapter } from "./raw-json.js";
import { RawJsonlAdapter } from "./raw-jsonl.js";
import { TextFileAdapter } from "./text-file.js";

const SUPPORTED_EXTENSIONS = new Set([".csv", ".json", ".jsonl", ".md", ".txt"]);

async function listFiles(root: string): Promise<string[]> {
  const entries = await fs.readdir(root, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = resolve(root, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(path)));
    if (entry.isFile() && SUPPORTED_EXTENSIONS.has(extname(entry.name).toLowerCase())) files.push(path);
  }
  return files;
}

function adapterFor(file: string, cfg: AdapterConfig): Adapter {
  const childConfig = { ...cfg, file };
  switch (extname(file).toLowerCase()) {
    case ".csv":
      return new RawCsvAdapter(childConfig);
    case ".json":
      return new RawJsonAdapter(childConfig);
    case ".jsonl":
      return new RawJsonlAdapter(childConfig);
    case ".md":
    case ".txt":
      return new TextFileAdapter(childConfig);
    default:
      throw new Error(`Unsupported import file: ${file}`);
  }
}

export class DirectoryAdapter extends Adapter {
  readonly name = "directory";
  readonly defaultLane = "document" as const;

  constructor(cfg: AdapterConfig = {}) {
    super(cfg);
    if (!cfg.file) throw new Error("--file <directory> is required for the directory adapter");
  }

  async count(): Promise<number | null> {
    let total = 0;
    for (const file of await listFiles(this.cfg.file!)) {
      const count = await adapterFor(file, this.cfg).count();
      if (count === null) return null;
      total += count;
    }
    return total;
  }

  async *iterate(): AsyncIterable<SourceRecord> {
    const root = resolve(this.cfg.file!);
    for (const file of await listFiles(root)) {
      const relativePath = relative(root, file);
      for await (const record of adapterFor(file, this.cfg).iterate()) {
        yield {
          ...record,
          sourceId: `${relativePath}:${record.sourceId ?? "document"}`,
          metadata: { ...record.metadata, importPath: relativePath },
        };
      }
    }
  }
}
