# Zotero Summary

Zotero Summary is a standalone, read-only companion for Zotero Desktop. It mirrors the collection tree and a strict allowlist of regular bibliographic item fields through Zotero's Local API, preserves structured collection summaries in a portable file vault, maintains a device-local SQLite index, and exposes the data through a CLI and loopback web UI. Note, attachment, and annotation records are not retained in the mirror, and attachment files are never read.

It never writes to Zotero and never reads `zotero.sqlite`.

## Setup

Requirements: [Vite Plus](https://viteplus.dev/) (`vp`), Node.js 24 or later, and Zotero Desktop with **Settings → Advanced → Allow other applications on this computer to communicate with Zotero** enabled. Vite Plus uses pnpm as this project's package-manager backend.

```powershell
vp install
vp pack
vp run cli -- --json status
vp run cli -- --json sync run --full
```

After `vp pack`, the built CLI can also be called directly:

```powershell
vp node dist/cli.mjs --json sync run --full
```

The first full sync creates:

- `~/.zotero-summary/data/`: portable canonical JSON, kept outside the source tree so code packaging and repository synchronization cannot include personal research data. It can be placed in a private Git repository or controlled cloud folder separately.
- `~/.zotero-summary/local/index.sqlite3`: rebuildable device-local index and run/job state. Do not synchronize this directory.

The source tree contains no personal Zotero data. Its ignored `.local/pnpm-store` directory is only the Vite Plus package-manager cache.

## Write summaries from an external agent

Always synchronize first, then inspect the pending collections and retrieve one collection's grounded context:

```powershell
vp node dist/cli.mjs --json sync run
vp node dist/cli.mjs --json summaries status
vp node dist/cli.mjs --json summaries context --collection COLLECTION_KEY --include-items --include-children
```

Write a structured result in two steps. The dry-run returns a short-lived validation token. Commit the identical JSON with that token and a stable idempotency key:

```powershell
vp node dist/cli.mjs --json summaries write --collection COLLECTION_KEY --result result.json --dry-run
vp node dist/cli.mjs --json summaries write --collection COLLECTION_KEY --result result.json --validation-token TOKEN --idempotency-key STABLE_KEY
```

Each write synchronizes Zotero again before checking `inputRevision`. It writes only to the portable vault and never changes Zotero.

Summary writes are rejected while a collection is `blocked`; update its children first. `summaries status` exposes `readyForUpdate` and reports retained summaries for deleted collections separately as `orphaned`.

For full incremental maintenance, use one bottom-up run and lease ready work in batches (20 jobs by default, configurable from 1 to 100):

```powershell
vp node dist/cli.mjs --json runs create --mode incremental --dry-run
vp node dist/cli.mjs --json runs create --mode incremental
vp node dist/cli.mjs --json jobs next-batch --run RUN_ID --worker AGENT_ID --limit 20
vp node dist/cli.mjs --json jobs submit-batch --run RUN_ID --results batch-results.json --dry-run
vp node dist/cli.mjs --json jobs submit-batch --run RUN_ID --results batch-results.json
```

Request another batch after every commit. The run is complete only when `jobs` is empty and `done` is true. Batch validation and commit isolate failures: valid entries appear under `accepted`, invalid entries under `rejected`, and accepted siblings are not rolled back.

## Query and serve

```powershell
vp run cli -- --json collections tree
vp run cli -- --json summaries context --collection COLLECTION_KEY --include-items --include-children
vp run cli -- serve
```

The web UI listens on `http://127.0.0.1:32119` by default. It provides a multi-level expandable collection tree, search, status badges, and an explicit Zotero sync button. Binding to non-loopback interfaces is intentionally rejected in the first release.

## Agent Skill

The repository includes `skills/use-zotero-summaries`. After building:

```powershell
vp run cli -- skill validate
vp run cli -- skill install
```

The Skill directs agents to use the stable CLI instead of private SQLite/vault implementation details.

## Development

```powershell
vp check
vp test run
vp pack
```

See [completed work](devdocs/FINISH.md) for the implemented baseline and [the follow-up plan](devdocs/PLAN.md) for remaining architecture, reliability, security, cross-device, and release work.
