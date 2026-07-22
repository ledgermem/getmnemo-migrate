import type { SourceRecord } from "./base.js";

export type FieldMap = Record<string, string>;

export function parseMap(spec: string | undefined): FieldMap {
  if (!spec) return { content: "content", id: "id" };
  const out: FieldMap = {};
  for (const part of spec.split(",")) {
    const separator = part.indexOf("=");
    if (separator < 1) continue;
    const target = part.slice(0, separator).trim();
    const source = part.slice(separator + 1).trim();
    if (target && source) out[target] = source;
  }
  if (!out.content) out.content = "content";
  if (!out.id) out.id = "id";
  return out;
}

export function pluck(obj: Record<string, unknown>, key: string): unknown {
  if (key === "*") return obj;
  if (!key.includes(".")) return obj[key];
  let current: unknown = obj;
  for (const segment of key.split(".")) {
    if (!current || typeof current !== "object" || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

export function recordFromObject(
  input: Record<string, unknown>,
  map: FieldMap,
  baseMetadata: Record<string, unknown>,
): SourceRecord | null {
  const rawContent = pluck(input, map.content!);
  const content =
    typeof rawContent === "string"
      ? rawContent
      : rawContent && typeof rawContent === "object"
        ? JSON.stringify(rawContent)
        : undefined;
  if (!content?.trim()) return null;

  const id = pluck(input, map.id!);
  const contentType = map.contentType ? pluck(input, map.contentType) : undefined;
  const container = map.container ? pluck(input, map.container) : undefined;
  const metadata: Record<string, unknown> = { ...baseMetadata };
  for (const [target, source] of Object.entries(map)) {
    if (
      target === "content" ||
      target === "id" ||
      target === "contentType" ||
      target === "container"
    ) {
      continue;
    }
    const value = pluck(input, source);
    if (value !== undefined) metadata[target] = value;
  }

  return {
    sourceId: typeof id === "string" || typeof id === "number" ? String(id) : undefined,
    content,
    metadata,
    contentType: typeof contentType === "string" ? contentType : undefined,
    containerTag:
      typeof container === "string" || typeof container === "number"
        ? String(container)
        : undefined,
  };
}
