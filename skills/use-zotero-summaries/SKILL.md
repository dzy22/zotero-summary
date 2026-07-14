---
name: use-zotero-summaries
description: Synchronize Zotero read-only data, query portable collection summaries and grounded paper context, inspect freshness, and safely write structured Summary updates to the portable vault through the zotero-summary CLI. Use when an agent needs Zotero research context for writing, analysis, planning, literature review, summary maintenance, or processing a summary run. Do not use for general Zotero item management or any operation that writes to Zotero itself.
---

# Use Zotero Summaries

Use the `zotero-summary` CLI as the only interface. Never read its SQLite index or vault files directly, and never call the Zotero API yourself.

## Synchronize and retrieve context

1. Run `zotero-summary --json sync run` before reading summary status. If Zotero is unavailable, report the existing offline state and stop unless the user explicitly accepts unverified data.
2. Run `zotero-summary --json summaries status` and inspect `verificationState`, `lastZoteroSyncAt`, counts, and `needsUpdate`.
   Only entries with `readyForUpdate=true` may be generated immediately. Process `blocked` entries only after their children become current; `orphaned` entries are retained history, not generation work.
3. Resolve a collection with `collections search <query> --json` when no stable key was supplied. Ask the user to choose if results are ambiguous.
4. Run `summaries context --collection <key> --include-items --include-children --max-items <n> --json`.
5. Treat `summary`, Zotero item metadata, and your own inference as distinct sources. Mention `stale`, `blocked`, `offline-unverified`, `orphaned`, `truncated`, and conflict warnings in the answer.
6. Request only the minimum context needed for the task. Do not load an entire private library by default.

Read [references/cli-reference.md](references/cli-reference.md) for command syntax. Read [references/data-contracts.md](references/data-contracts.md) before interpreting freshness, provenance, truncation, or errors.

## Write a Summary directly

Use direct writes when updating or filling a Summary without a pre-created run.

1. Synchronize and obtain `inputRevision` from `summaries status` or `summaries context`.
2. Create a JSON result containing `schemaVersion`, the exact `inputRevision`, four structured summary fields, generation metadata, and optional external references.
3. Run `summaries write --collection <key> --result <file> --dry-run --json`.
4. Commit the identical file with `--validation-token <token> --idempotency-key <stable-key> --json`.
5. Run `summaries status --json` and confirm the collection is current.

The application synchronizes Zotero again before both validation and commit. Discard the result and rebuild context on `stale-job`.
It rejects direct writes to `blocked` collections.

## Process a generation run

Only create or continue a run when explicitly requested.

1. Preview new scope with `runs create --dry-run --json`.
2. Create the approved run without `--dry-run`.
3. Prefer `jobs next-batch --run <runID> --worker <id> --limit 20 --json`. The default limit is 20; reduce it for context limits or raise it up to 100 when safe.
4. Ground each result's four summary fields only in that job's direct items and child summaries. Do not invent claims when abstracts are absent. Do not return HTML or Markdown headings.
5. Put the independently generated results into the batch envelope documented in `references/data-contracts.md`. Include a stable idempotency key per entry.
6. Submit the identical batch file first with `jobs submit-batch ... --dry-run --json`, then without `--dry-run` to commit the entries accepted by validation.
7. Inspect both `accepted` and `rejected`. A rejection never cancels accepted siblings. Correct and resubmit validation errors; release or fail work that cannot be completed. A stale job is automatically released so a replacement can be fetched.
8. Repeatedly request the next batch. Stop the run loop only when the response has `jobs=[]` and `done=true`. An empty batch with `done=false` is not completion: inspect `emptyReason`, `retryable`, leases, failed jobs, and `runs show`.
9. After run completion, synchronize again and inspect `summaries status`. If actionable stale/blocked entries remain because Zotero changed or new collections appeared, create another incremental run. Use a bounded number of convergence passes (normally 3), then report remaining work rather than looping forever.

The older `jobs next` and `jobs submit` commands remain available for one-at-a-time processing. Release a lease when deliberately stopping. Call `jobs fail` on a model failure instead of abandoning a lease.

## Guardrails

- Never write to Zotero; this application is read-only toward Zotero.
- Never generate Zotero note HTML, note keys, collection membership, or revision hashes.
- Never bypass the CLI to inspect private storage.
- Never create a full run or commit a Summary without explicit user intent.
- Never treat a title without an abstract as evidence of findings or conclusions.
- Never omit freshness, verification, provenance, or truncation warnings that affect reliability.
