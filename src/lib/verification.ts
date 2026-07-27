export interface VerificationQuestion {
  question: string;
  expect: string[];
  limit?: number;
  searchMode?: "hybrid" | "memories" | "documents";
}

export interface RetrievalClient {
  search(
    question: string,
    containerTag: string,
    options?: { limit?: number; searchMode?: VerificationQuestion["searchMode"] },
  ): Promise<unknown>;
}

export interface VerificationResult {
  question: string;
  passed: boolean;
  missing: string[];
  matchedResultIds: string[];
}

export interface VerificationReport {
  schemaVersion: "getmnemo-migrate.verification.v1";
  containerTag: string;
  passed: number;
  failed: number;
  results: VerificationResult[];
}

interface SearchContent {
  id?: string;
  content: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function contentFromItem(value: unknown): SearchContent | null {
  if (!isRecord(value)) return null;
  const content =
    typeof value.content === "string"
      ? value.content
      : typeof value.memory === "string"
        ? value.memory
        : typeof value.text === "string"
          ? value.text
          : null;
  if (content === null) return null;
  const id = [value.memoryId, value.documentId, value.id].find(
    (candidate): candidate is string => typeof candidate === "string",
  );
  return { ...(id ? { id } : {}), content };
}

function searchContents(response: unknown): SearchContent[] {
  if (!isRecord(response)) return [];
  const collections = ["results", "positivePreferences", "hardConstraints"];
  return collections.flatMap((key) => {
    const value = response[key];
    return Array.isArray(value)
      ? value.map(contentFromItem).filter((item): item is SearchContent => item !== null)
      : [];
  });
}

export async function verifyRetrieval(
  client: RetrievalClient,
  containerTag: string,
  questions: VerificationQuestion[],
): Promise<VerificationReport> {
  const results: VerificationResult[] = [];
  for (const item of questions) {
    const response = await client.search(item.question, containerTag, {
      limit: item.limit,
      searchMode: item.searchMode,
    });
    const contents = searchContents(response);
    const matchedResultIds: string[] = [];
    const missing = item.expect.filter((expected) => {
      const needle = expected.toLocaleLowerCase();
      const matches = contents.filter(({ content }) =>
        content.toLocaleLowerCase().includes(needle));
      for (const match of matches) {
        if (match.id && !matchedResultIds.includes(match.id)) matchedResultIds.push(match.id);
      }
      return matches.length === 0;
    });
    results.push({
      question: item.question,
      passed: missing.length === 0,
      missing,
      matchedResultIds,
    });
  }
  return {
    schemaVersion: "getmnemo-migrate.verification.v1",
    containerTag,
    passed: results.filter((result) => result.passed).length,
    failed: results.filter((result) => !result.passed).length,
    results,
  };
}
