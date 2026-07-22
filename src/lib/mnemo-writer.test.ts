import { afterEach, describe, expect, it, vi } from "vitest";
import { MnemoWriter, sourceIdentity, splitDocument } from "./mnemo-writer.js";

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
      return new Response(JSON.stringify({ id: "memory_1" }), {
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
        bodies.push(JSON.parse(String(init?.body)) as (typeof bodies)[number]);
        return new Response(JSON.stringify({ id: "memory" }), {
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
