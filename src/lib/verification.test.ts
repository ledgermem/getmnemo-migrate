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
      expect.objectContaining({ passed: true, missing: [] }),
      expect.objectContaining({ passed: false, missing: ["Enterprise"] }),
    ]);
  });
});
