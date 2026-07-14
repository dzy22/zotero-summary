# Data contracts

## Reliability fields

- `freshness=current`: the selected Summary matches the current verified semantic input.
- `freshness=stale`: the collection can be regenerated, but no Summary matches the current input.
- `freshness=blocked`: at least one child Summary is not current.
- `freshness=orphaned`: a retained Summary refers to a deleted collection.
- `freshness=offline-unverified`: portable data is available but has not been checked against Zotero on this device.
- `readyForUpdate=true`: the collection is stale and all child Summaries are current, so an agent may generate it now.
- `verificationState=verified`: the latest successful sync completed without the library version changing during the read.
- `truncated=true`: the context response omitted some direct items because of `--max-items`.

Always carry these fields into downstream reasoning when they affect confidence.

## Provenance

Summary `source.type` is either:

- `generated`: produced through a structured run/job.
- `external-agent`: written through the generic CLI, optionally with references to source records such as Zotero Notes.
- `legacy-zotero-note`: read-only provenance retained for data imported before the product migration command was removed.

External provenance can include typed references and metadata. Do not use those fields to modify Zotero.

`summaries status` returns orphaned Summary groups separately from `needsUpdate`. Orphaned history is never a generation target.

Item `contentRevision` is semantic: Zotero object version, tags, attachment metadata, and other fields not supplied to the Summary agent do not affect it. Note, attachment, and annotation records are excluded from the mirror.

## Context response

`summaries context --json` returns:

- collection key, name, path, and summary level
- freshness, reasons, input revision, verification state, and last sync time
- selected structured Summary with provenance
- bounded direct items with titles, abstracts, creators, and content revisions
- child collection summaries
- sanitized Manual notes text
- truncation and warning fields

Direct Summary writes are accepted only for non-blocked collections. A successful commit returns the freshness obtained by rebuilding the snapshot; it is not a hard-coded status.

## Batch job result

`jobs next-batch` returns `jobs`, `done`, `emptyReason`, `retryable`, and the current run counters. Every returned job has its own job ID, lease token, input revision, collection, direct items, and child summaries.

The equivalent HTTP endpoints are `POST /api/v1/jobs/next-batch` and `POST /api/v1/jobs/submit-batch`.

Return multiple independent results in one envelope:

```json
{
  "schemaVersion": "1.0",
  "results": [
    {
      "jobID": "job_...",
      "leaseToken": "lease_...",
      "idempotencyKey": "run:collection:input-revision",
      "result": {
        "schemaVersion": "1.0",
        "jobID": "job_...",
        "inputRevision": "sha256:...",
        "summary": {
          "oneParagraphSummary": "...",
          "mainThemes": ["...", "..."],
          "childCollectionSummaries": [],
          "openQuestions": ["..."]
        },
        "generation": {
          "model": "agent-model",
          "generatedAt": "2026-07-13T00:00:00.000Z"
        }
      }
    }
  ]
}
```

The server validates entries independently and returns `accepted`, `rejected`, per-entry errors and counts. Valid entries can commit even when siblings are rejected. Batch commit requires an idempotency key for every entry. Parent and child jobs are never leased in the same ready batch.

## Errors

Machine errors have this shape:

```json
{
  "schemaVersion": "1.0",
  "ok": false,
  "error": {
    "code": "collection-ambiguous",
    "message": "...",
    "details": {},
    "retryable": false
  }
}
```

Do not retry `stale-job`, lease mismatch, or ambiguity without obtaining new state. Retry transient Zotero errors only when `retryable` is true.
