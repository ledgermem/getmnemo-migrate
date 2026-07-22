import { Adapter, AdapterConfig, SourceRecord } from "./base.js";

interface SuperMemoryItem {
  id?: string;
  memory?: string;
  metadata?: Record<string, unknown>;
  createdAt?: string;
  updatedAt?: string;
  version?: number;
  isLatest?: boolean;
  isForgotten?: boolean;
}

interface SuperMemoryPage {
  memoryEntries?: SuperMemoryItem[];
  pagination?: {
    currentPage?: number;
    totalPages?: number;
    totalItems?: number;
    limit?: number;
  };
}

const DEFAULT_BASE_URL = "https://api.supermemory.ai";

export class SupermemoryAdapter extends Adapter {
  readonly name = "supermemory";
  readonly defaultLane = "memory" as const;

  private apiKey: string;
  private baseUrl: string;

  constructor(cfg: AdapterConfig = {}) {
    super(cfg);
    const key = process.env.SUPERMEMORY_API_KEY;
    if (!key) {
      throw new Error("SUPERMEMORY_API_KEY is required for the supermemory adapter");
    }
    if (!cfg.sourceContainers?.length) {
      throw new Error("--source-container is required for the supermemory adapter");
    }
    this.apiKey = key;
    this.baseUrl = (cfg.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, "");
  }

  private async request(page: number, limit: number): Promise<SuperMemoryPage> {
    const res = await fetch(new URL("/v4/memories/list", this.baseUrl + "/"), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        containerTags: this.cfg.sourceContainers,
        limit,
        page,
      }),
    });
    if (!res.ok) {
      throw new Error(`supermemory request failed: ${res.status} ${res.statusText}`);
    }
    return (await res.json()) as SuperMemoryPage;
  }

  async count(): Promise<number | null> {
    const page = await this.request(1, 1);
    return page.pagination?.totalItems ?? null;
  }

  async *iterate(): AsyncIterable<SourceRecord> {
    const pageSize = this.cfg.pageSize ?? 100;
    let pageNumber = 1;
    let totalPages = 1;
    do {
      const page = await this.request(pageNumber, pageSize);
      for (const item of page.memoryEntries ?? []) {
        const content = item.memory;
        if (!content) continue;
        yield {
          sourceId: item.id,
          content,
          metadata: {
            source: "supermemory",
            ...(item.createdAt ? { sourceCreatedAt: item.createdAt } : {}),
            ...(item.updatedAt ? { sourceUpdatedAt: item.updatedAt } : {}),
            ...(item.version !== undefined ? { sourceVersion: item.version } : {}),
            ...(item.isLatest !== undefined ? { sourceIsLatest: item.isLatest } : {}),
            ...(item.isForgotten !== undefined ? { sourceIsForgotten: item.isForgotten } : {}),
            ...(item.metadata ?? {}),
          },
        };
      }
      totalPages = page.pagination?.totalPages ?? pageNumber;
      pageNumber += 1;
    } while (pageNumber <= totalPages);
  }
}
