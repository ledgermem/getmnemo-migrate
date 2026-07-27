import type { MnemoWriterConfig } from "./mnemo-writer.js";

type Environment = NodeJS.ProcessEnv;

function currentOrLegacy(
  env: Environment,
  currentName: string,
  legacyName: string,
): string | undefined {
  return env[currentName] ?? env[legacyName];
}

export function destinationConfigFromEnv(env: Environment = process.env): MnemoWriterConfig {
  const apiKey = currentOrLegacy(env, "MNEMO_API_KEY", "GETMNEMO_API_KEY");
  const workspaceId = currentOrLegacy(env, "MNEMO_WORKSPACE_ID", "GETMNEMO_WORKSPACE_ID");
  if (!apiKey || !workspaceId) {
    throw new Error(
      "MNEMO_API_KEY and MNEMO_WORKSPACE_ID must be set " +
        "(GETMNEMO_API_KEY and GETMNEMO_WORKSPACE_ID remain supported)",
    );
  }

  const apiUrl = currentOrLegacy(env, "MNEMO_API_URL", "GETMNEMO_API_URL");
  return {
    apiKey,
    workspaceId,
    ...(apiUrl ? { apiUrl } : {}),
  };
}

export function resolveContainerTag(
  explicit: string | undefined,
  env: Environment = process.env,
): string {
  const containerTag =
    explicit ?? currentOrLegacy(env, "MNEMO_CONTAINER_TAG", "GETMNEMO_CONTAINER_TAG");
  if (!containerTag) {
    throw new Error(
      "--container or MNEMO_CONTAINER_TAG is required " +
        "(GETMNEMO_CONTAINER_TAG remains supported)",
    );
  }
  return containerTag;
}

export function migrationDirectoryFromEnv(
  env: Environment = process.env,
): string | undefined {
  return currentOrLegacy(env, "MNEMO_MIGRATION_DIR", "GETMNEMO_MIGRATION_DIR");
}
