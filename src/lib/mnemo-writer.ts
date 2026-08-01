import { createHash } from "node:crypto";
import type { ImportLane, SourceRecord } from "../adapters/index.js";

const MAX_DOCUMENT_CHARS = 450_000;
const MAX_MEMORY_CHARS = 3_900;
const MAX_ATTEMPTS = 5;
const MAX_BATCH_DOCUMENTS = 50;
const MAX_BATCH_MEMORIES = 100;
const MAX_BATCH_BODY_BYTES = 64_000;

export interface WriteOptions {
  lane: ImportLane;
  source: string;
  containerTag: string;
}

export interface WriteResult {
  reused: boolean;
  remoteJobIds: string[];
}

export interface BatchWriteInput {
  record: SourceRecord;
  options: WriteOptions;
}

export type BatchWriteResult = WriteResult | Error;

export interface RemoteJob {
  id: string;
  status: string;
  error?: { code?: string | null; message?: string | null } | null;
}

export interface DestinationWriter {
  write(record: SourceRecord, options: WriteOptions): Promise<WriteResult>;
  writeBatch?(inputs: BatchWriteInput[]): Promise<BatchWriteResult[]>;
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

class MnemoHttpError extends Error {
  readonly retryable: boolean;

  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "MnemoHttpError";
    this.retryable = status === 429 || status >= 500;
  }
}

class MnemoProtocolError extends Error {
  readonly retryable = false;

  constructor(message: string) {
    super(`Mnemo protocol error: ${message}`);
    this.name = "MnemoProtocolError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseMemoryReceipt(
  value: unknown,
  expectedItems: number,
): Array<"created" | "deduplicated"> {
  if (!isRecord(value) || !Array.isArray(value.items) || value.items.length !== expectedItems) {
    throw new MnemoProtocolError(`expected ${expectedItems} returned memories`);
  }
  const receipt = value.receipt;
  if (!isRecord(receipt) || receipt.status !== "searchable" || !Array.isArray(receipt.items)) {
    throw new MnemoProtocolError("missing searchable memory receipt");
  }
  if (receipt.items.length !== expectedItems) {
    throw new MnemoProtocolError(`expected ${expectedItems} memory receipt items`);
  }

  const statuses: Array<"created" | "deduplicated" | undefined> = Array.from({
    length: expectedItems,
  });
  for (const item of receipt.items) {
    if (!isRecord(item)) throw new MnemoProtocolError("memory receipt item is not an object");
    const index = item.inputIndex;
    if (
      typeof index !== "number" ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= expectedItems ||
      statuses[index] !== undefined
    ) {
      throw new MnemoProtocolError("memory receipt indexes are missing, duplicated, or invalid");
    }
    if (typeof item.memoryId !== "string" || item.memoryId.length === 0) {
      throw new MnemoProtocolError(`memory receipt item ${index} has no memory id`);
    }
    const returnedMemory = value.items[index];
    if (!isRecord(returnedMemory) || returnedMemory.id !== item.memoryId) {
      throw new MnemoProtocolError(
        `memory receipt item ${index} does not match the returned memory`,
      );
    }
    if (item.status !== "created" && item.status !== "deduplicated") {
      throw new MnemoProtocolError(`memory receipt item ${index} has an unknown status`);
    }
    statuses[index] = item.status;
  }
  if (statuses.some((status) => status === undefined)) {
    throw new MnemoProtocolError("memory receipt omitted an input item");
  }

  if (value.stats !== undefined) {
    if (!isRecord(value.stats)) throw new MnemoProtocolError("memory stats are not an object");
    const created = statuses.filter((status) => status === "created").length;
    const deduplicated = expectedItems - created;
    if (
      value.stats.total !== expectedItems ||
      value.stats.created !== created ||
      value.stats.deduplicated !== deduplicated
    ) {
      throw new MnemoProtocolError("memory stats do not match receipt outcomes");
    }
  }

  return statuses as Array<"created" | "deduplicated">;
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
        lastError = new MnemoHttpError(
          response.status,
          `Mnemo request failed: ${response.status} ${body.slice(0, 500)}`,
        );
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

  async writeBatch(inputs: BatchWriteInput[]): Promise<BatchWriteResult[]> {
    if (inputs.length === 0) return [];
    if (inputs.every(({ record, options }) =>
      options.lane === "memory" && splitContent(record.content, MAX_MEMORY_CHARS).length === 1)) {
      return this.writeMemoryBatches(inputs);
    }
    if (inputs.some(({ record, options }) =>
      options.lane !== "document" || splitDocument(record.content).length !== 1)) {
      return Promise.all(inputs.map(({ record, options }) =>
        this.write(record, options).catch((error: unknown) =>
          error instanceof Error ? error : new Error(String(error)))));
    }

    const outputs: BatchWriteResult[] = [];
    let offset = 0;
    while (offset < inputs.length) {
      let end = Math.min(offset + MAX_BATCH_DOCUMENTS, inputs.length);
      let documents = inputs.slice(offset, end).map(({ record, options }) =>
        this.documentPayload(record, options));
      while (documents.length > 1 && Buffer.byteLength(JSON.stringify({ documents })) > MAX_BATCH_BODY_BYTES) {
        end -= 1;
        documents = inputs.slice(offset, end).map(({ record, options }) =>
          this.documentPayload(record, options));
      }

      if (Buffer.byteLength(JSON.stringify({ documents })) > MAX_BATCH_BODY_BYTES) {
        const input = inputs[offset]!;
        outputs.push(await this.write(input.record, input.options).catch((error: unknown) =>
          error instanceof Error ? error : new Error(String(error))));
        offset += 1;
        continue;
      }

      try {
        const response = await this.request<unknown>(
          "/v1/documents/batch",
          {
            method: "POST",
            body: JSON.stringify({ documents }),
          },
        );
        if (!isRecord(response) || !Array.isArray(response.results)) {
          throw new MnemoProtocolError("document batch response has no results array");
        }
        const typedResults: Array<{
          index: number;
          status: "accepted" | "failed";
          jobId?: string;
          reused?: boolean;
          error?: string;
        }> = [];
        const seenIndexes = new Set<number>();
        for (const rawResult of response.results) {
          if (!isRecord(rawResult)) {
            throw new MnemoProtocolError("document batch result is not an object");
          }
          const index = rawResult.index;
          if (
            typeof index !== "number" ||
            !Number.isInteger(index) ||
            index < 0 ||
            index >= documents.length ||
            seenIndexes.has(index)
          ) {
            throw new MnemoProtocolError(
              "document result indexes are missing, duplicated, or invalid",
            );
          }
          if (rawResult.status !== "accepted" && rawResult.status !== "failed") {
            throw new MnemoProtocolError(`document result ${index} has an unknown status`);
          }
          seenIndexes.add(index);
          typedResults.push({
            index,
            status: rawResult.status,
            ...(typeof rawResult.jobId === "string" ? { jobId: rawResult.jobId } : {}),
            ...(typeof rawResult.reused === "boolean" ? { reused: rawResult.reused } : {}),
            ...(typeof rawResult.error === "string" ? { error: rawResult.error } : {}),
          });
        }
        if (seenIndexes.size !== documents.length) {
          throw new MnemoProtocolError("document batch response omitted an input item");
        }
        const acceptedCount = typedResults.filter(
          (result) => result.status === "accepted",
        ).length;
        const failedCount = typedResults.length - acceptedCount;
        if (
          response.success !== acceptedCount ||
          response.failed !== failedCount
        ) {
          throw new MnemoProtocolError(
            "document batch totals do not match item outcomes",
          );
        }
        const byIndex = new Map(typedResults.map((result) => [result.index, result]));
        for (let index = 0; index < documents.length; index += 1) {
          const result = byIndex.get(index);
          if (!result) {
            outputs.push(new Error(`Mnemo batch response omitted item ${index}`));
          } else if (result.status === "failed") {
            outputs.push(new Error(result.error ?? `Mnemo batch item ${index} failed`));
          } else if (!result.jobId) {
            outputs.push(new Error(`Mnemo batch item ${index} did not return a job id`));
          } else {
            outputs.push({ reused: result.reused === true, remoteJobIds: [result.jobId] });
          }
        }
      } catch (error) {
        if (error instanceof MnemoHttpError && [404, 405, 501].includes(error.status)) {
          const fallback = await Promise.all(inputs.slice(offset, end).map(({ record, options }) =>
            this.write(record, options).catch((writeError: unknown) =>
              writeError instanceof Error ? writeError : new Error(String(writeError)))));
          outputs.push(...fallback);
        } else {
          const normalized = error instanceof Error ? error : new Error(String(error));
          outputs.push(...documents.map(() => normalized));
        }
      }
      offset = end;
    }
    return outputs;
  }

  private async writeMemoryBatches(inputs: BatchWriteInput[]): Promise<BatchWriteResult[]> {
    const outputs: BatchWriteResult[] = Array.from(
      { length: inputs.length },
      () => new Error("Mnemo memory batch did not produce a result"),
    );
    const groups = new Map<string, Array<{ index: number; input: BatchWriteInput }>>();
    inputs.forEach((input, index) => {
      const group = groups.get(input.options.containerTag) ?? [];
      group.push({ index, input });
      groups.set(input.options.containerTag, group);
    });

    for (const [containerTag, group] of groups) {
      let offset = 0;
      while (offset < group.length) {
        let end = Math.min(offset + MAX_BATCH_MEMORIES, group.length);
        let chunk = group.slice(offset, end);
        let items = chunk.map(({ input }) =>
          this.memoryItemPayload(input.record, input.options));
        while (
          items.length > 1 &&
          Buffer.byteLength(JSON.stringify({ containerTag, items })) > MAX_BATCH_BODY_BYTES
        ) {
          end -= 1;
          chunk = group.slice(offset, end);
          items = chunk.map(({ input }) =>
            this.memoryItemPayload(input.record, input.options));
        }

        if (Buffer.byteLength(JSON.stringify({ containerTag, items })) > MAX_BATCH_BODY_BYTES) {
          const first = chunk[0];
          if (!first) throw new Error("Mnemo memory batch unexpectedly contained no records");
          const { index, input } = first;
          outputs[index] = await this.write(input.record, input.options).catch(
            (error: unknown) => error instanceof Error ? error : new Error(String(error)),
          );
          offset = end;
          continue;
        }

        await this.writeMemoryChunk(containerTag, chunk, outputs);
        offset = end;
      }
    }
    return outputs;
  }

  private async writeMemoryChunk(
    containerTag: string,
    chunk: Array<{ index: number; input: BatchWriteInput }>,
    outputs: BatchWriteResult[],
  ): Promise<void> {
    const items = chunk.map(({ input }) =>
      this.memoryItemPayload(input.record, input.options));
    try {
      const response = await this.request<unknown>("/v1/memories", {
        method: "POST",
        body: JSON.stringify({ containerTag, items }),
      });
      const statuses = parseMemoryReceipt(response, items.length);
      chunk.forEach(({ index }, resultIndex) => {
        outputs[index] = {
          reused: statuses[resultIndex] === "deduplicated",
          remoteJobIds: [],
        };
      });
    } catch (error) {
      const normalized = error instanceof Error ? error : new Error(String(error));
      const itemSpecific =
        error instanceof MnemoHttpError && [400, 409, 413, 422].includes(error.status);
      if (itemSpecific && chunk.length > 1) {
        const midpoint = Math.floor(chunk.length / 2);
        await this.writeMemoryChunk(containerTag, chunk.slice(0, midpoint), outputs);
        await this.writeMemoryChunk(containerTag, chunk.slice(midpoint), outputs);
        return;
      }
      for (const { index } of chunk) outputs[index] = normalized;
    }
  }

  private importMetadata(record: SourceRecord, source: string): Record<string, unknown> {
    return {
      ...(record.metadata ?? {}),
      importSource: source,
      importSourceId: sourceIdentity(record),
    };
  }

  private documentPayload(record: SourceRecord, options: WriteOptions): Record<string, unknown> {
    const identity = sourceIdentity(record);
    return {
      containerTag: options.containerTag,
      content: record.content,
      contentType: record.contentType ?? "record",
      customId: `imp_${sha256(`${options.source}:${identity}`)}`,
      metadata: this.importMetadata(record, options.source),
    };
  }

  private memoryItemPayload(
    record: SourceRecord,
    options: WriteOptions,
    content = record.content,
    suffix = "",
    part?: { index: number; total: number },
  ): Record<string, unknown> {
    const identity = sourceIdentity(record);
    return {
      content,
      idempotencyKey: `imp_${sha256(`${options.source}:${identity}${suffix}`)}`,
      metadata: {
        ...this.importMetadata(record, options.source),
        ...(part ? { importPart: part.index, importParts: part.total } : {}),
      },
      source: { provider: options.source, sourceId: identity },
    };
  }

  private async writeMemory(record: SourceRecord, options: WriteOptions): Promise<WriteResult> {
    const chunks = splitContent(record.content, MAX_MEMORY_CHARS);
    let reused = true;
    for (let index = 0; index < chunks.length; index += 1) {
      const suffix = chunks.length === 1 ? "" : `:part:${index + 1}-of-${chunks.length}`;
      const response = await this.request<unknown>("/v1/memories", {
        method: "POST",
        body: JSON.stringify({
          containerTag: options.containerTag,
          items: [this.memoryItemPayload(
            record,
            options,
            chunks[index],
            suffix,
            chunks.length > 1 ? { index: index + 1, total: chunks.length } : undefined,
          )],
        }),
      });
      reused = parseMemoryReceipt(response, 1)[0] === "deduplicated" && reused;
    }
    return { reused, remoteJobIds: [] };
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

  async search(
    question: string,
    containerTag: string,
    options: { limit?: number; searchMode?: "hybrid" | "memories" | "documents" } = {},
  ): Promise<unknown> {
    return this.request("/v1/search", {
      method: "POST",
      body: JSON.stringify({
        q: question,
        containerTag,
        searchMode: options.searchMode ?? "hybrid",
        limit: options.limit ?? 10,
        includeSources: true,
      }),
    });
  }
}

export { splitDocument };
