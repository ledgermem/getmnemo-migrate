import { afterEach, describe, expect, it, vi } from "vitest";
import { SupermemoryAdapter } from "./supermemory.js";

afterEach(() => {
  delete process.env.SUPERMEMORY_API_KEY;
  vi.unstubAllGlobals();
});

describe("SupermemoryAdapter", () => {
  it("reads current v4 memory pages for an explicitly scoped source container", async () => {
    process.env.SUPERMEMORY_API_KEY = "source-key";
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        requests.push({ url: String(url), body });
        const page = Number(body.page);
        return new Response(
          JSON.stringify({
            memoryEntries: [
              {
                id: `memory-${page}`,
                memory: page === 1 ? "first memory" : "second memory",
                createdAt: "2026-07-22T00:00:00.000Z",
              },
            ],
            pagination: { currentPage: page, totalPages: 2, totalItems: 2, limit: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const adapter = new SupermemoryAdapter({
      sourceContainers: ["customer:alpha"],
      pageSize: 1,
    });
    const records = [];
    for await (const record of adapter.iterate()) records.push(record);

    expect(requests).toHaveLength(2);
    expect(requests[0]).toEqual({
      url: "https://api.supermemory.ai/v4/memories/list",
      body: { containerTags: ["customer:alpha"], limit: 1, page: 1 },
    });
    expect(records.map((record) => record.content)).toEqual(["first memory", "second memory"]);
  });
});
