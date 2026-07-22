export type ImportLane = "memory" | "document";

export interface SourceRecord {
  /** Provider-native id; carried into Mnemo metadata for traceability. */
  sourceId?: string;
  /** Free-form text content to be stored as a memory. */
  content: string;
  /** Optional metadata to merge into the Mnemo memory. */
  metadata?: Record<string, unknown>;
  /** Optional source-provided content classification. */
  contentType?: string;
  /** Optional per-record destination container resolved from source data. */
  containerTag?: string;
}

export interface AdapterIssue {
  sourceId: string;
  error: string;
}

export type AdapterIssueHandler = (issue: AdapterIssue) => void | Promise<void>;

export interface AdapterConfig {
  /** Optional path to a JSONL file (used by raw-jsonl adapter). */
  file?: string;
  /** Optional mapping like `content=text,id=mem_id`. */
  map?: string;
  /** Optional explicit user/agent id (some providers require it). */
  user?: string;
  /** Optional override for the provider base URL. */
  baseUrl?: string;
  /** Page size hint for paginated providers. */
  pageSize?: number;
  /** Source-side containers to read from when the provider requires scoping. */
  sourceContainers?: string[];
}

export abstract class Adapter {
  abstract readonly name: string;
  abstract readonly defaultLane: ImportLane;

  private issueHandler?: AdapterIssueHandler;

  constructor(protected readonly cfg: AdapterConfig = {}) {}

  setIssueHandler(handler: AdapterIssueHandler): void {
    this.issueHandler = handler;
  }

  protected async reportIssue(issue: AdapterIssue): Promise<void> {
    await this.issueHandler?.(issue);
  }

  /** Best-effort total record count. Return null if unknown. */
  abstract count(): Promise<number | null>;

  /** Async iterator yielding source records. */
  abstract iterate(): AsyncIterable<SourceRecord>;
}
