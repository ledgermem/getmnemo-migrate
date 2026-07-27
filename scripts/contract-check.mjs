#!/usr/bin/env node

const OPENAPI_URL = process.env.MNEMO_OPENAPI_URL ?? "https://mnemohq.com/openapi.json";

function fail(message) {
  throw new Error(`[contract] ${message}`);
}

function operation(spec, path, method) {
  const value = spec.paths?.[path]?.[method];
  if (!value) fail(`missing ${method.toUpperCase()} ${path}`);
  return value;
}

function requestSchemaName(spec, path, method) {
  const schema =
    operation(spec, path, method).requestBody?.content?.["application/json"]?.schema;
  const ref = schema?.$ref;
  if (typeof ref !== "string") fail(`${method.toUpperCase()} ${path} has no request schema`);
  return ref.split("/").at(-1);
}

function schema(spec, name) {
  const value = spec.components?.schemas?.[name];
  if (!value) fail(`missing schema ${name}`);
  return value;
}

function requireProperties(value, name, properties) {
  for (const property of properties) {
    if (!value.properties?.[property]) fail(`${name} is missing property ${property}`);
  }
}

const response = await fetch(OPENAPI_URL);
if (!response.ok) fail(`could not fetch ${OPENAPI_URL}: HTTP ${response.status}`);
const spec = await response.json();

for (const [path, method] of [
  ["/v1/memories", "post"],
  ["/v1/documents", "post"],
  ["/v1/documents/batch", "post"],
  ["/v1/jobs", "get"],
  ["/v1/search", "post"],
]) {
  operation(spec, path, method);
}

const memoriesName = requestSchemaName(spec, "/v1/memories", "post");
const memories = schema(spec, memoriesName);
requireProperties(memories, memoriesName, ["containerTag", "items"]);
if (memories.properties.items.maxItems !== 100) {
  fail(`${memoriesName}.items maxItems must be 100`);
}

const batchName = requestSchemaName(spec, "/v1/documents/batch", "post");
const batch = schema(spec, batchName);
requireProperties(batch, batchName, ["documents"]);
if (batch.properties.documents.maxItems !== 50) {
  fail(`${batchName}.documents maxItems must be 50`);
}

const searchName = requestSchemaName(spec, "/v1/search", "post");
const search = schema(spec, searchName);
requireProperties(search, searchName, [
  "q",
  "containerTag",
  "searchMode",
  "limit",
  "includeSources",
]);

console.log(`[contract] PASS: migration API matches ${OPENAPI_URL}`);
