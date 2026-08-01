# Pilot Integration Contract

This is the minimum integration surface for the Kira, governance, and Mnemo pilot discussed on 22 July 2026.

## Responsibility Boundary

```text
customer-approved exports
        |
        v
Mnemo Migrate -> Mnemo ingestion and isolated memory
                         |
                         v
               governance and guardrails
                         |
                         v
                 Kira and swarm agents
```

Mnemo owns historical import, source provenance, customer isolation, durable memory, and retrieval. The governance layer decides which memories an agent may use and applies business protocols. Kira and swarm agents own user interaction and task execution.

The pilot does not require Mnemo to hold HubSpot, Notion, database, or email credentials. The customer exports approved data, the import is reviewed locally, and only the approved export is sent to Mnemo. Native source connectors can be evaluated later from observed pilot demand.

## Pilot Inputs

Start with a bounded export rather than every available system:

- one customer;
- one source, such as a HubSpot CSV export;
- one Mnemo workspace and one customer-specific container;
- a small customer-approved retrieval question set;
- no secrets, credentials, or fields outside the agreed pilot scope.

## Import Procedure

```bash
getmnemo-migrate plan from raw-csv \
  --file ./hubspot-export.csv \
  --map 'content=*,id=Record ID'

getmnemo-migrate from raw-csv \
  --file ./hubspot-export.csv \
  --map 'content=*,id=Record ID' \
  --container pilot:customer-name \
  --concurrency 5

getmnemo-migrate reconcile mig_... --json
getmnemo-migrate retry-failed mig_... --json
getmnemo-migrate verify mig_... \
  --questions ./acceptance-questions.json \
  --json
```

Record the migration job ID and keep the local migration directory until acceptance is complete. A paused or interrupted import is resumed with `getmnemo-migrate resume <jobId>`; it does not restart successful records. Each accepted record and its remote job IDs are committed together in the local outcome journal. `retry-failed` creates a separate auditable job containing only the latest unresolved retryable writes.

## Runtime API Contract

The integrated system needs three Mnemo operations:

| Operation | Endpoint | Purpose |
| --- | --- | --- |
| Add source material | `POST /v1/documents/batch` | Bounded asynchronous ingestion with per-record results, provenance, and deterministic `customId`. |
| Single-write fallback | `POST /v1/documents` | Used automatically for oversized records or older API deployments. |
| Check ingestion | `GET /v1/jobs?ids=...` | Completion and failure reconciliation in groups of at most 50 job IDs. |
| Retrieve context | `POST /v1/search` | Scoped retrieval for the governance layer before an agent acts. |

Authenticate with a Mnemo API key and `x-workspace-id`. Every document and search request must use the pilot customer container. API credentials stay in the server-side governance service, never in Kira’s browser or prompt.

The governance layer should call search with `includeSources: true` so it can retain evidence, then apply its own access rules before returning context to an agent.

## Acceptance Evidence

The pilot is ready for agent integration when all of the following are true:

- the import plan count matches the approved export;
- the final report has no pending jobs and any failed records are explained or retried;
- rerunning or resuming does not create duplicate source records;
- customer-approved test questions retrieve the expected current context and provenance;
- the machine-readable verification report has zero failed questions;
- searches cannot cross the pilot customer’s workspace and container boundary;
- removing Mnemo access from the governance service prevents further reads and writes.

## Deliberately Deferred

- direct HubSpot or Notion OAuth connectors;
- continuous bidirectional synchronization;
- governance policy authoring inside Mnemo;
- Kira prompt conversion and swarm construction;
- broad ingestion of every customer system before pilot retrieval is validated.
