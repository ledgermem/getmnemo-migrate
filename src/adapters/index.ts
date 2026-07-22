import { Adapter, AdapterConfig } from "./base.js";
import { Mem0Adapter } from "./mem0.js";
import { ZepAdapter } from "./zep.js";
import { SupermemoryAdapter } from "./supermemory.js";
import { LettaAdapter } from "./letta.js";
import { RawJsonlAdapter } from "./raw-jsonl.js";
import { RawJsonAdapter } from "./raw-json.js";
import { RawCsvAdapter } from "./raw-csv.js";
import { TextFileAdapter } from "./text-file.js";
import { DirectoryAdapter } from "./directory.js";

export type AdapterName =
  | "mem0"
  | "zep"
  | "supermemory"
  | "letta"
  | "raw-jsonl"
  | "raw-json"
  | "raw-csv"
  | "text-file"
  | "directory";

export const ADAPTER_NAMES: AdapterName[] = [
  "mem0",
  "zep",
  "supermemory",
  "letta",
  "raw-jsonl",
  "raw-json",
  "raw-csv",
  "text-file",
  "directory",
];

export function createAdapter(name: string, cfg: AdapterConfig = {}): Adapter {
  switch (name) {
    case "mem0":
      return new Mem0Adapter(cfg);
    case "zep":
      return new ZepAdapter(cfg);
    case "supermemory":
      return new SupermemoryAdapter(cfg);
    case "letta":
      return new LettaAdapter(cfg);
    case "raw-jsonl":
      return new RawJsonlAdapter(cfg);
    case "raw-json":
      return new RawJsonAdapter(cfg);
    case "raw-csv":
      return new RawCsvAdapter(cfg);
    case "text-file":
      return new TextFileAdapter(cfg);
    case "directory":
      return new DirectoryAdapter(cfg);
    default:
      throw new Error(`Unknown adapter "${name}". Valid: ${ADAPTER_NAMES.join(", ")}`);
  }
}

export { Adapter };
export type { AdapterConfig, ImportLane, SourceRecord } from "./base.js";
