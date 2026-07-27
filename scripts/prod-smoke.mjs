#!/usr/bin/env node

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const API_URL = (process.env.MNEMO_API_URL ?? "https://api.mnemohq.com").replace(/\/$/, "");
const PROPAGATION_WAIT_MS = 3_000;

function fail(message) {
  throw new Error(`[smoke] ${message}`);
}

function required(name) {
  const value = process.env[name];
  if (!value) fail(`${name} is not set`);
  return value;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hits(response) {
  return Array.isArray(response?.results) ? response.results : [];
}

function hitContent(hit) {
  return typeof hit?.content === "string" ? hit.content : "";
}

function hitId(hit) {
  for (const value of [hit?.memoryId, hit?.id]) {
    if (typeof value === "string") return value;
  }
  return null;
}

async function api(path, init = {}) {
  const response = await fetch(`${API_URL}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${required("MNEMO_API_KEY")}`,
      "x-workspace-id": required("MNEMO_WORKSPACE_ID"),
      Accept: "application/json",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
    },
  });
  if (!response.ok) {
    fail(`${init.method ?? "GET"} ${path} returned ${response.status}: ${(await response.text()).slice(0, 300)}`);
  }
  return response.status === 204 ? null : response.json();
}

async function search(query, containerTag) {
  return api("/v1/search", {
    method: "POST",
    body: JSON.stringify({
      q: query,
      containerTag,
      searchMode: "memories",
      limit: 10,
      includeSources: true,
    }),
  });
}

const workspace = await mkdtemp(join(tmpdir(), "getmnemo-migrate-smoke-"));
const createdIds = new Set();

try {
  const base = required("MNEMO_TEST_CONTAINER");
  const nonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const colon = base.indexOf(":");
  const type = colon >= 0 ? base.slice(0, colon) : "user";
  const id = colon >= 0 ? base.slice(colon + 1) : base;
  const containerA = `${type}:${id}-migrate-a-${nonce}`;
  const containerB = `${type}:${id}-migrate-b-${nonce}`;
  const alpha = `${nonce} migration codeword ALPHA`;
  const bravo = `${nonce} migration codeword BRAVO`;
  const sourcePath = join(workspace, "source.jsonl");
  await writeFile(
    sourcePath,
    [
      JSON.stringify({ id: "alpha", content: alpha, container: containerA }),
      JSON.stringify({ id: "bravo", content: bravo, container: containerB }),
    ].join("\n") + "\n",
  );

  const result = spawnSync(
    process.execPath,
    [
      "dist/cli.js",
      "from",
      "raw-jsonl",
      "--file",
      sourcePath,
      "--map",
      "content=content,id=id,container=container",
      "--lane",
      "memory",
      "--container",
      `${type}:${id}-fallback-${nonce}`,
      "--json",
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        MNEMO_MIGRATION_DIR: join(workspace, "jobs"),
      },
    },
  );
  if (result.status !== 0) {
    fail(`CLI import failed:\n${result.stderr || result.stdout}`);
  }
  const report = JSON.parse(result.stdout);
  if (report?.job?.written !== 2 || report?.job?.failed !== 0) {
    fail(`CLI report was not a clean two-record import: ${result.stdout}`);
  }

  await sleep(PROPAGATION_WAIT_MS);
  const [ownA, ownB, crossA, crossB] = await Promise.all([
    search(alpha, containerA),
    search(bravo, containerB),
    search(alpha, containerB),
    search(bravo, containerA),
  ]);
  for (const hit of [...hits(ownA), ...hits(ownB)]) {
    const memoryId = hitId(hit);
    if (memoryId) createdIds.add(memoryId);
  }
  if (!hits(ownA).some((hit) => hitContent(hit).includes(alpha))) {
    fail("container A did not return its imported memory");
  }
  if (!hits(ownB).some((hit) => hitContent(hit).includes(bravo))) {
    fail("container B did not return its imported memory");
  }
  if (hits(crossA).some((hit) => hitContent(hit).includes(alpha))) {
    fail("tenant isolation failure: container A memory appeared in container B");
  }
  if (hits(crossB).some((hit) => hitContent(hit).includes(bravo))) {
    fail("tenant isolation failure: container B memory appeared in container A");
  }

  console.log("[smoke] PASS: CLI import, retrieval, and container isolation");
} finally {
  for (const memoryId of createdIds) {
    try {
      await api(`/v1/memories/${encodeURIComponent(memoryId)}?permanent=true`, {
        method: "DELETE",
      });
    } catch (error) {
      console.warn(`[smoke] cleanup warning for ${memoryId}: ${error.message}`);
    }
  }
  await rm(workspace, { recursive: true, force: true });
}
