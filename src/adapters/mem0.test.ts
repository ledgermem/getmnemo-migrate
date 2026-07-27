import { afterEach, describe, expect, it, vi } from "vitest";
import { Mem0Adapter } from "./mem0.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Mem0Adapter", () => {
  it("uses the current v3 filtered memory listing contract", async () => {
    vi.stubEnv("MEM0_API_KEY", "mem0-test-key");
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        requests.push({ url: String(url), init });
        return new Response(
          JSON.stringify({
            count: 1,
            next: null,
            results: [
              {
                id: "mem_1",
                memory: "Customer prefers email.",
                created_at: "2026-07-01T00:00:00Z",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const adapter = new Mem0Adapter({ user: "customer-42", pageSize: 50 });
    const records = [];
    for await (const record of adapter.iterate()) records.push(record);

    expect(requests).toHaveLength(1);
    expect(new URL(requests[0]!.url).pathname).toBe("/v3/memories/");
    expect(new URL(requests[0]!.url).searchParams.get("page_size")).toBe("50");
    expect(requests[0]!.init?.method).toBe("POST");
    expect(JSON.parse(String(requests[0]!.init?.body))).toEqual({
      filters: { user_id: "customer-42" },
    });
    expect(records).toEqual([
      expect.objectContaining({
        sourceId: "mem_1",
        content: "Customer prefers email.",
      }),
    ]);
  });

  it("falls back to the legacy v1 listing contract when v3 is unavailable", async () => {
    vi.stubEnv("MEM0_API_KEY", "mem0-test-key");
    const paths: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request) => {
        const path = new URL(String(url)).pathname;
        paths.push(path);
        if (path === "/v3/memories/") {
          return new Response("not found", { status: 404 });
        }
        return new Response(JSON.stringify({ count: 3, next: null, results: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    const adapter = new Mem0Adapter({ user: "customer-42" });

    await expect(adapter.count()).resolves.toBe(3);
    expect(paths).toEqual(["/v3/memories/", "/v1/memories/"]);
  });
});
