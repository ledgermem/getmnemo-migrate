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
}

export interface VerificationReport {
  schemaVersion: "getmnemo-migrate.verification.v1";
  containerTag: string;
  passed: number;
  failed: number;
  results: VerificationResult[];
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
    const haystack = JSON.stringify(response).toLocaleLowerCase();
    const missing = item.expect.filter((value) => !haystack.includes(value.toLocaleLowerCase()));
    results.push({ question: item.question, passed: missing.length === 0, missing });
  }
  return {
    schemaVersion: "getmnemo-migrate.verification.v1",
    containerTag,
    passed: results.filter((result) => result.passed).length,
    failed: results.filter((result) => !result.passed).length,
    results,
  };
}
