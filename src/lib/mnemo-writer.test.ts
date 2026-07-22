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
