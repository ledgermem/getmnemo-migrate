import { Adapter, AdapterConfig, SourceRecord } from "./base.js";

interface Mem0Memory {
  id?: string;
  memory?: string;
  text?: string;
  user_id?: string;
  agent_id?: string;
  metadata?: Record<string, unknown>;
  created_at?: string;
}

interface Mem0Page {
  results?: Mem0Memory[];
  next?: string | null;
  count?: number;
}

const DEFAULT_BASE_URL = "https://api.mem0.ai";
const FALLBACK_STATUSES = new Set([404, 405, 501]);

class Mem0HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "Mem0HttpError";
  }
}

export class Mem0Adapter extends Adapter {
  readonly name = "mem0";
  readonly defaultLane = "memory" as const;

  private apiKey: string;
  private baseUrl: string;
  private apiVersion: "v3" | "v1" | null = null;

  constructor(cfg: AdapterConfig = {}) {
    super(cfg);
    const key = process.env.MEM0_API_KEY;
    if (!key) {
      throw new Error("MEM0_API_KEY is required for the mem0 adapter");
    }
    this.apiKey = key;
    this.baseUrl = (cfg.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, "");
  }

  private async request(path: string, init: RequestInit = {}): Promise<Mem0Page> {
    const res = await fetch(new URL(path, this.baseUrl + "/"), {
      ...init,
      headers: {
        Authorization: `Token ${this.apiKey}`,
        Accept: "application/json",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...init.headers,
      },
    });
    if (!res.ok) {
      throw new Mem0HttpError(
        res.status,
        `mem0 request failed: ${res.status} ${res.statusText}`,
      );
    }
    return (await res.json()) as Mem0Page;
  }

  private requestV3(page: number, pageSize: number): Promise<Mem0Page> {
    return this.request(`/v3/memories/?page=${page}&page_size=${pageSize}`, {
      method: "POST",
      body: JSON.stringify({ filters: { user_id: this.cfg.user } }),
    });
  }

  private requestV1(path: string): Promise<Mem0Page> {
    return this.request(path);
  }

  private async firstPage(pageSize: number): Promise<Mem0Page> {
    if (this.cfg.user && this.apiVersion !== "v1") {
      try {
        const page = await this.requestV3(1, pageSize);
        this.apiVersion = "v3";
        return page;
      } catch (error) {
        if (!(error instanceof Mem0HttpError) || !FALLBACK_STATUSES.has(error.status)) {
          throw error;
        }
      }
    }

    this.apiVersion = "v1";
    const params = new URLSearchParams({ page: "1", page_size: String(pageSize) });
    if (this.cfg.user) params.set("user_id", this.cfg.user);
    return this.requestV1(`/v1/memories/?${params.toString()}`);
  }

  async count(): Promise<number | null> {
    const page = await this.firstPage(1);
    return typeof page.count === "number" ? page.count : null;
  }

  async *iterate(): AsyncIterable<SourceRecord> {
    const pageSize = this.cfg.pageSize ?? 100;
    let page = await this.firstPage(pageSize);
    let pageNumber = 1;
    while (true) {
      const results = page.results ?? [];
      for (const m of results) {
        const content = m.memory ?? m.text;
        if (!content) continue;
        yield {
          sourceId: m.id,
          content,
          metadata: {
            source: "mem0",
            ...(m.user_id ? { userId: m.user_id } : {}),
            ...(m.agent_id ? { agentId: m.agent_id } : {}),
            ...(m.created_at ? { sourceCreatedAt: m.created_at } : {}),
            ...(m.metadata ?? {}),
          },
        };
      }
      if (!page.next) break;
      if (this.apiVersion === "v3") {
        pageNumber += 1;
        page = await this.requestV3(pageNumber, pageSize);
      } else {
        page = await this.requestV1(page.next.replace(this.baseUrl, ""));
      }
    }
  }
}
