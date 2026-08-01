import { afterEach, describe, expect, it, vi } from "vitest";
import { MnemoWriter, sourceIdentity, splitDocument } from "./mnemo-writer.js";

function memoryResponse(
  items: Array<{ idempotencyKey: string }>,
  statuses: Array<"created" | "deduplicated"> = items.map(() => "created"),
): Record<string, unknown> {
  const created = statuses.filter((status) => status === "created").length;
  return {
    items: items.map((item, index) => ({
      id: `mem_${index + 1}`,
      idempotencyKey: item.idempotencyKey,
    })),
    stats: {
      total: items.length,
      created,
      deduplicated: items.length - created,
    },
    receipt: {
      writeId: "22222222-2222-4222-8222-222222222222",
      status: "searchable",
      searchableAt: "2026-07-28T09:15:00.000Z",
      items: items.map((_, inputIndex) => ({
        inputIndex,
        memoryId: `mem_${inputIndex + 1}`,
        status: statuses[inputIndex],
      })),
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("MnemoWriter", () => {
  it("uses a stable content identity when a source id is absent", () => {
    const first = sourceIdentity({ content: "same content" });
    const second = sourceIdentity({ content: "same content" });
    expect(first).toBe(second);
    expect(first).toMatch(/^sha256:/);
  });

  it("splits large documents deterministically within the API limit", () => {
    const content = `${"a".repeat(449_000)}\n${"b".repeat(451_000)}`;
    const chunks = splitDocument(content);
    expect(chunks.length).toBe(3);
    expect(chunks.every((chunk) => chunk.length <= 450_000)).toBe(true);
    expect(chunks.join("")).toBe(content);
  });

  it("writes document chunks with deterministic custom ids and provenance", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), init });
      return new Response(JSON.stringify({ jobId: `job_${requests.length}`, reused: false }), {
        status: 202,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const writer = new MnemoWriter({ apiKey: "key", workspaceId: "workspace", apiUrl: "https://api.test" });

    const result = await writer.write(
      { sourceId: "crm-42", content: "Customer history", metadata: { customerId: "42" } },
      { lane: "document", source: "raw-json", containerTag: "customer-import" },
    );
    const body = JSON.parse(String(requests[0]?.init?.body)) as Record<string, unknown>;

    expect(requests[0]?.url).toBe("https://api.test/v1/documents");
    expect(body.containerTag).toBe("customer-import");
    expect(body.customId).toMatch(/^imp_[a-f0-9]{64}$/);
    expect(body.metadata).toMatchObject({
      customerId: "42",
      importSource: "raw-json",
      importSourceId: "crm-42",
    });
    expect(result.remoteJobIds).toEqual(["job_1"]);
  });

  it("writes small documents through the batch endpoint", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        requests.push({ url: String(url), init });
        return new Response(
          JSON.stringify({
            success: 2,
            failed: 0,
            results: [
              { index: 0, status: "accepted", jobId: "job_1", reused: false },
              { index: 1, status: "accepted", jobId: "job_2", reused: true },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );
    const writer = new MnemoWriter({ apiKey: "key", workspaceId: "workspace", apiUrl: "https://api.test" });

    const results = await writer.writeBatch([
      {
        record: { sourceId: "1", content: "First" },
        options: { lane: "document", source: "raw-jsonl", containerTag: "customer:one" },
      },
      {
        record: { sourceId: "2", content: "Second" },
        options: { lane: "document", source: "raw-jsonl", containerTag: "customer:two" },
      },
    ]);
    const body = JSON.parse(String(requests[0]?.init?.body)) as { documents: unknown[] };

    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe("https://api.test/v1/documents/batch");
    expect(body.documents).toHaveLength(2);
    expect(results).toEqual([
      { reused: false, remoteJobIds: ["job_1"] },
      { reused: true, remoteJobIds: ["job_2"] },
    ]);
  });

  it("fails every document when batch totals contradict the item results", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            success: 2,
            failed: 0,
            results: [
              { index: 0, status: "accepted", jobId: "job_1", reused: false },
              { index: 1, status: "failed", error: "invalid document" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )),
    );
    const writer = new MnemoWriter({
      apiKey: "key",
      workspaceId: "workspace",
      apiUrl: "https://api.test",
    });

    const results = await writer.writeBatch([
      {
        record: { sourceId: "1", content: "First" },
        options: { lane: "document", source: "raw-jsonl", containerTag: "customer:one" },
      },
      {
        record: { sourceId: "2", content: "Second" },
        options: { lane: "document", source: "raw-jsonl", containerTag: "customer:one" },
      },
    ]);

    expect(results.every((result) => result instanceof Error)).toBe(true);
    expect((results[0] as Error).message).toMatch(/protocol/i);
  });

  it("fails every document when the batch response repeats an input index", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            success: 2,
            failed: 0,
            results: [
              { index: 0, status: "accepted", jobId: "job_1", reused: false },
              { index: 0, status: "accepted", jobId: "job_2", reused: false },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )),
    );
    const writer = new MnemoWriter({
      apiKey: "key",
      workspaceId: "workspace",
      apiUrl: "https://api.test",
    });

    const results = await writer.writeBatch([
      {
        record: { sourceId: "1", content: "First" },
        options: { lane: "document", source: "raw-jsonl", containerTag: "customer:one" },
      },
      {
        record: { sourceId: "2", content: "Second" },
        options: { lane: "document", source: "raw-jsonl", containerTag: "customer:one" },
      },
    ]);

    expect(results.every((result) => result instanceof Error)).toBe(true);
  });

  it("writes same-container memories in one batch request", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        requests.push({ url: String(url), init });
        const body = JSON.parse(String(init?.body)) as {
          items: Array<{ idempotencyKey: string }>;
        };
        return new Response(
          JSON.stringify(memoryResponse(body.items)),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );
    const writer = new MnemoWriter({
      apiKey: "key",
      workspaceId: "workspace",
      apiUrl: "https://api.test",
    });

    const results = await writer.writeBatch([
      {
        record: { sourceId: "1", content: "First memory" },
        options: { lane: "memory", source: "mem0", containerTag: "customer:one" },
      },
      {
        record: { sourceId: "2", content: "Second memory" },
        options: { lane: "memory", source: "mem0", containerTag: "customer:one" },
      },
    ]);
    const body = JSON.parse(String(requests[0]?.init?.body)) as { items: unknown[] };

    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe("https://api.test/v1/memories");
    expect(body.items).toHaveLength(2);
    expect(results).toEqual([
      { reused: false, remoteJobIds: [] },
      { reused: false, remoteJobIds: [] },
    ]);
  });

  it("maps deduplicated memory receipts to reused import records", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as {
          items: Array<{ idempotencyKey: string }>;
        };
        return new Response(JSON.stringify(memoryResponse(body.items, ["deduplicated", "created"])), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    const writer = new MnemoWriter({
      apiKey: "key",
      workspaceId: "workspace",
      apiUrl: "https://api.test",
    });

    const results = await writer.writeBatch([
      {
        record: { sourceId: "1", content: "Existing memory" },
        options: { lane: "memory", source: "mem0", containerTag: "customer:one" },
      },
      {
        record: { sourceId: "2", content: "New memory" },
        options: { lane: "memory", source: "mem0", containerTag: "customer:one" },
      },
    ]);

    expect(results).toEqual([
      { reused: true, remoteJobIds: [] },
      { reused: false, remoteJobIds: [] },
    ]);
  });

  it("fails closed when a successful memory response omits a receipt item", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as {
          items: Array<{ idempotencyKey: string }>;
        };
        const response = memoryResponse(body.items);
        (response.receipt as { items: unknown[] }).items.pop();
        return new Response(JSON.stringify(response), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    const writer = new MnemoWriter({
      apiKey: "key",
      workspaceId: "workspace",
      apiUrl: "https://api.test",
    });

    const results = await writer.writeBatch([
      {
        record: { sourceId: "1", content: "First memory" },
        options: { lane: "memory", source: "mem0", containerTag: "customer:one" },
      },
      {
        record: { sourceId: "2", content: "Second memory" },
        options: { lane: "memory", source: "mem0", containerTag: "customer:one" },
      },
    ]);

    expect(results).toHaveLength(2);
    expect(results.every((result) => result instanceof Error)).toBe(true);
    expect((results[0] as Error).message).toMatch(/receipt/i);
  });

  it("fails closed when a memory receipt points at a different returned memory", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as {
          items: Array<{ idempotencyKey: string }>;
        };
        const response = memoryResponse(body.items);
        (
          (response.receipt as { items: Array<{ memoryId: string }> }).items[0]!
        ).memoryId = "mem_different";
        return new Response(JSON.stringify(response), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    const writer = new MnemoWriter({
      apiKey: "key",
      workspaceId: "workspace",
      apiUrl: "https://api.test",
    });

    const results = await writer.writeBatch([
      {
        record: { sourceId: "1", content: "First memory" },
        options: { lane: "memory", source: "mem0", containerTag: "customer:one" },
      },
    ]);

    expect(results[0]).toBeInstanceOf(Error);
    expect((results[0] as Error).message).toMatch(/receipt/i);
  });

  it("isolates a malformed memory after a batch is rejected", async () => {
    const requestSizes: number[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as {
          items: Array<{ content: string; idempotencyKey: string }>;
        };
        requestSizes.push(body.items.length);
        if (body.items.length > 1 || body.items[0]?.content === "bad memory") {
          return new Response("invalid memory", { status: 400 });
        }
        return new Response(
          JSON.stringify(memoryResponse(body.items)),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );
    const writer = new MnemoWriter({
      apiKey: "key",
      workspaceId: "workspace",
      apiUrl: "https://api.test",
    });

    const results = await writer.writeBatch([
      {
        record: { sourceId: "1", content: "first good memory" },
        options: { lane: "memory", source: "mem0", containerTag: "customer:one" },
      },
      {
        record: { sourceId: "2", content: "bad memory" },
        options: { lane: "memory", source: "mem0", containerTag: "customer:one" },
      },
      {
        record: { sourceId: "3", content: "second good memory" },
        options: { lane: "memory", source: "mem0", containerTag: "customer:one" },
      },
    ]);

    expect(requestSizes).toEqual([3, 1, 2, 1, 1]);
    expect(results[0]).toEqual({ reused: false, remoteJobIds: [] });
    expect(results[1]).toBeInstanceOf(Error);
    expect(results[2]).toEqual({ reused: false, remoteJobIds: [] });
  });

  it("does not fan out an unauthorized memory batch", async () => {
    const fetchMock = vi.fn(async () => new Response("unauthorized", { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);
    const writer = new MnemoWriter({
      apiKey: "bad-key",
      workspaceId: "workspace",
      apiUrl: "https://api.test",
    });

    const results = await writer.writeBatch([
      {
        record: { sourceId: "1", content: "First memory" },
        options: { lane: "memory", source: "mem0", containerTag: "customer:one" },
      },
      {
        record: { sourceId: "2", content: "Second memory" },
        options: { lane: "memory", source: "mem0", containerTag: "customer:one" },
      },
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(results.every((result) => result instanceof Error)).toBe(true);
  });

  it("falls back to individual writes when the batch endpoint is unavailable", async () => {
    const paths: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request) => {
        const path = new URL(String(url)).pathname;
        paths.push(path);
        if (path === "/v1/documents/batch") return new Response("not found", { status: 404 });
        return new Response(JSON.stringify({ jobId: `job_${paths.length}`, reused: false }), {
          status: 202,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    const writer = new MnemoWriter({ apiKey: "key", workspaceId: "workspace", apiUrl: "https://api.test" });

    const results = await writer.writeBatch([
      {
        record: { sourceId: "1", content: "First" },
        options: { lane: "document", source: "raw-jsonl", containerTag: "customer:one" },
      },
      {
        record: { sourceId: "2", content: "Second" },
        options: { lane: "document", source: "raw-jsonl", containerTag: "customer:two" },
      },
    ]);

    expect(paths).toEqual(["/v1/documents/batch", "/v1/documents", "/v1/documents"]);
    expect(results.every((result) => result instanceof Error)).toBe(false);
  });

  it("retries rate limits and preserves the same request body", async () => {
    const bodies: string[] = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(String(init?.body));
      if (bodies.length === 1) {
        return new Response("busy", { status: 429, headers: { "retry-after": "0" } });
      }
      const body = JSON.parse(bodies[bodies.length - 1]!) as {
        items: Array<{ idempotencyKey: string }>;
      };
      return new Response(JSON.stringify(memoryResponse(body.items)), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const writer = new MnemoWriter({ apiKey: "key", workspaceId: "workspace", apiUrl: "https://api.test" });

    await writer.write(
      { sourceId: "1", content: "A durable fact" },
      { lane: "memory", source: "mem0", containerTag: "import" },
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(bodies[0]).toBe(bodies[1]);
  });

  it("splits oversized atomic memories before calling the API", async () => {
    const bodies: Array<{ items: Array<{ content: string; metadata: Record<string, unknown> }> }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as (typeof bodies)[number] & {
          items: Array<{ idempotencyKey: string }>;
        };
        bodies.push(body);
        return new Response(JSON.stringify(memoryResponse(body.items)), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    const writer = new MnemoWriter({ apiKey: "key", workspaceId: "workspace", apiUrl: "https://api.test" });

    await writer.write(
      { sourceId: "long", content: "a".repeat(7_000) },
      { lane: "memory", source: "mem0", containerTag: "import" },
    );
    expect(bodies).toHaveLength(2);
    expect(bodies.every((body) => body.items[0]!.content.length <= 3_900)).toBe(true);
    expect(bodies.map((body) => body.items[0]!.content).join("")).toBe("a".repeat(7_000));
    expect(bodies[0]?.items[0]?.metadata).toMatchObject({ importPart: 1, importParts: 2 });
  });
});
