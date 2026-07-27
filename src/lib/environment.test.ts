import { afterEach, describe, expect, it, vi } from "vitest";
import {
  destinationConfigFromEnv,
  migrationDirectoryFromEnv,
  resolveContainerTag,
} from "./environment.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("migration environment", () => {
  it("prefers MNEMO variables while keeping GETMNEMO aliases", () => {
    vi.stubEnv("MNEMO_API_KEY", "current-key");
    vi.stubEnv("GETMNEMO_API_KEY", "legacy-key");
    vi.stubEnv("MNEMO_WORKSPACE_ID", "current-workspace");
    vi.stubEnv("GETMNEMO_WORKSPACE_ID", "legacy-workspace");
    vi.stubEnv("MNEMO_API_URL", "https://current.example");
    vi.stubEnv("GETMNEMO_API_URL", "https://legacy.example");

    expect(destinationConfigFromEnv()).toEqual({
      apiKey: "current-key",
      workspaceId: "current-workspace",
      apiUrl: "https://current.example",
    });
  });

  it("uses legacy aliases when current names are absent", () => {
    vi.stubEnv("GETMNEMO_API_KEY", "legacy-key");
    vi.stubEnv("GETMNEMO_WORKSPACE_ID", "legacy-workspace");
    vi.stubEnv("GETMNEMO_CONTAINER_TAG", "customer:legacy");
    vi.stubEnv("GETMNEMO_MIGRATION_DIR", "/tmp/legacy-migrations");

    expect(destinationConfigFromEnv()).toMatchObject({
      apiKey: "legacy-key",
      workspaceId: "legacy-workspace",
    });
    expect(resolveContainerTag(undefined)).toBe("customer:legacy");
    expect(migrationDirectoryFromEnv()).toBe("/tmp/legacy-migrations");
  });

  it("prefers an explicit container over environment defaults", () => {
    vi.stubEnv("MNEMO_CONTAINER_TAG", "customer:environment");

    expect(resolveContainerTag("customer:explicit")).toBe("customer:explicit");
  });
});
