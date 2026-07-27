import { describe, expect, it } from "vitest";
import { verifyRetrieval, type RetrievalClient } from "./verification.js";

describe("verifyRetrieval", () => {
  it("reports missing expectations without hiding successful questions", async () => {
    const client: RetrievalClient = {
      search: async (query) => query.includes("support")
        ? { results: [{ content: "Support is available within two business hours." }] }
        : { results: [{ content: "The plan is Basic." }] },
    };

    const report = await verifyRetrieval(client, "pilot:customer", [
      { question: "What is the support SLA?", expect: ["two business hours"] },
      { question: "What is the plan?", expect: ["Enterprise"] },
    ]);

    expect(report.passed).toBe(1);
    expect(report.failed).toBe(1);
    expect(report.results).toEqual([
      expect.objectContaining({ passed: true, missing: [], matchedResultIds: [] }),
      expect.objectContaining({ passed: false, missing: ["Enterprise"], matchedResultIds: [] }),
    ]);
  });

  it("does not pass when an expected phrase appears only in metadata", async () => {
    const client: RetrievalClient = {
      search: async () => ({
        results: [
          {
            memoryId: "mem_1",
            content: "The customer is on the Basic plan.",
            metadata: { previousPlan: "Enterprise" },
          },
        ],
      }),
    };

    const report = await verifyRetrieval(client, "pilot:customer", [
      { question: "What is the plan?", expect: ["Enterprise"] },
    ]);

    expect(report.failed).toBe(1);
    expect(report.results[0]).toEqual({
      question: "What is the plan?",
      passed: false,
      missing: ["Enterprise"],
      matchedResultIds: [],
    });
  });

  it("reports the result ids that supported a passing expectation", async () => {
    const client: RetrievalClient = {
      search: async () => ({
        results: [
          { memoryId: "mem_1", content: "Support responds within two business hours." },
          { resultType: "document", id: "doc_2", content: "Escalations go to the duty manager." },
        ],
      }),
    };

    const report = await verifyRetrieval(client, "pilot:customer", [
      {
        question: "What is the support process?",
        expect: ["two business hours", "duty manager"],
      },
    ]);

    expect(report.results[0]).toEqual({
      question: "What is the support process?",
      passed: true,
      missing: [],
      matchedResultIds: ["mem_1", "doc_2"],
    });
  });
});
