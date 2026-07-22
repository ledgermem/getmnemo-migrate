import { createHash } from "node:crypto";
import type { ImportLane, SourceRecord } from "../adapters/index.js";

const MAX_DOCUMENT_CHARS = 450_000;
const MAX_MEMORY_CHARS = 3_900;
const MAX_ATTEMPTS = 5;

export interface WriteOptions {
  lane: ImportLane;
  source: string;
  containerTag: string;
}

export interface WriteResult {
  reused: boolean;
  remoteJobIds: string[];
}

export interface RemoteJob {
  id: string;
  status: string;
  error?: { code?: string | null; message?: string | null } | null;
}

export interface DestinationWriter {
  write(record: SourceRecord, options: WriteOptions): Promise<WriteResult>;
  getJobs(ids: string[]): Promise<RemoteJob[]>;
}

export interface MnemoWriterConfig {
  apiKey: string;
  workspaceId: string;
  apiUrl?: string;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function sourceIdentity(record: SourceRecord): string {
  return record.sourceId ?? `sha256:${sha256(record.content)}`;
}

function splitContent(content: string, maxChars: number): string[] {
  if (content.length <= maxChars) return [content];
  const chunks: string[] = [];
  let offset = 0;
  while (offset < content.length) {
    let end = Math.min(offset + maxChars, content.length);
    if (end < content.length) {
      const newline = content.lastIndexOf("\n", end);
      if (newline > offset + maxChars * 0.75) end = newline + 1;
    }
    chunks.push(content.slice(offset, end));
    offset = end;
  }
  return chunks;
}

function splitDocument(content: string): string[] {
  return splitContent(content, MAX_DOCUMENT_CHARS);
}

function retryDelayMs(response: Response | null, attempt: number): number {
  const retryAfter = response?.headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  }
  return Math.min(30_000, 500 * 2 ** attempt);
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export class MnemoWriter implements DestinationWriter {
  private readonly apiUrl: string;

  constructor(private readonly config: MnemoWriterConfig) {
    this.apiUrl = (config.apiUrl ?? "https://api.mnemohq.com").replace(/\/$/, "");
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    let lastError: Error | null = null;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      let response: Response | null = null;
      try {
        response = await fetch(`${this.apiUrl}${path}`, {
          ...init,
          headers: {
            Authorization: `Bearer ${this.config.apiKey}`,
            "x-workspace-id": this.config.workspaceId,
            Accept: "application/json",
            ...(init.body ? { "Content-Type": "application/json" } : {}),
            ...init.headers,
          },
          signal: AbortSignal.timeout(60_000),
        });
        if (response.ok) return (await response.json()) as T;

        const body = await response.text();
        lastError = new Error(`Mnemo request failed: ${response.status} ${body.slice(0, 500)}`);
        if (response.status !== 429 && response.status < 500) throw lastError;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (response && response.status !== 429 && response.status < 500) throw lastError;
      }
      if (attempt < MAX_ATTEMPTS - 1) await sleep(retryDelayMs(response, attempt));
    }
    throw lastError ?? new Error("Mnemo request failed");
  }

  async write(record: SourceRecord, options: WriteOptions): Promise<WriteResult> {
    return options.lane === "document"
      ? this.writeDocument(record, options)
      : this.writeMemory(record, options);
  }

  private importMetadata(record: SourceRecord, source: string): Record<string, unknown> {
    return {
      ...(record.metadata ?? {}),
      importSource: source,
      importSourceId: sourceIdentity(record),
    };
  }

  private async writeMemory(record: SourceRecord, options: WriteOptions): Promise<WriteResult> {
    const identity = sourceIdentity(record);
    const chunks = splitContent(record.content, MAX_MEMORY_CHARS);
    for (let index = 0; index < chunks.length; index += 1) {
      const suffix = chunks.length === 1 ? "" : `:part:${index + 1}-of-${chunks.length}`;
      await this.request("/v1/memories", {
        method: "POST",
        body: JSON.stringify({
          containerTag: options.containerTag,
          items: [
            {
              content: chunks[index],
              idempotencyKey: `imp_${sha256(`${options.source}:${identity}${suffix}`)}`,
              metadata: {
                ...this.importMetadata(record, options.source),
                ...(chunks.length > 1 ? { importPart: index + 1, importParts: chunks.length } : {}),
              },
              source: { provider: options.source, sourceId: identity },
            },
          ],
        }),
      });
    }
    return { reused: false, remoteJobIds: [] };
  }

  private async writeDocument(record: SourceRecord, options: WriteOptions): Promise<WriteResult> {
    const identity = sourceIdentity(record);
    const chunks = splitDocument(record.content);
    const remoteJobIds: string[] = [];
    let reused = true;

    for (let index = 0; index < chunks.length; index += 1) {
      const suffix = chunks.length === 1 ? "" : `:part:${index + 1}-of-${chunks.length}`;
      const response = await this.request<{ jobId: string; reused?: boolean }>("/v1/documents", {
        method: "POST",
        body: JSON.stringify({
          containerTag: options.containerTag,
          content: chunks[index],
          contentType: record.contentType ?? "record",
          customId: `imp_${sha256(`${options.source}:${identity}${suffix}`)}`,
          metadata: {
            ...this.importMetadata(record, options.source),
            ...(chunks.length > 1 ? { importPart: index + 1, importParts: chunks.length } : {}),
          },
        }),
      });
      remoteJobIds.push(response.jobId);
      reused = reused && response.reused === true;
    }

    return { reused, remoteJobIds };
  }

  async getJobs(ids: string[]): Promise<RemoteJob[]> {
    if (ids.length === 0) return [];
    if (ids.length > 50) throw new Error("Mnemo job lookup accepts at most 50 ids");
    const response = await this.request<{ items: RemoteJob[] }>(
      `/v1/jobs?ids=${encodeURIComponent(ids.join(","))}`,
    );
    return response.items;
  }
}

export { splitDocument };
