# CLI reference

Place global flags before the command when possible:

```text
zotero-summary [--data-dir <path>] [--local-dir <path>] [--json|--jsonl] <command>
```

## Read-only queries

```text
status
libraries list
collections tree [--library <identity>] [--root <key>] [--without-items]
collections show <key> [--library <identity>]
collections search <query> [--library <identity>]
items show <key> [--library <identity>]
items list --collection <key> [--library <identity>]
items search <query> [--library <identity>] [--type <itemType>]
summaries get --collection <key> [--library <identity>] [--revision <hash>]
summaries history --collection <key> [--library <identity>]
summaries search <query> [--library <identity>]
summaries status [--library <identity>] [--root <key>]
summaries context --collection <key> [--library <identity>] [--include-items] [--include-children] [--max-items <n>]
runs list
runs show <runID>
sync status [--library <identity>]
vault verify
skill path
skill validate
```

## Explicit local mutations

These commands modify the portable vault or device-local index, never Zotero:

```text
sync plan [--full] [--library <identity>]
sync run [--full] [--library <identity>]
summaries write --collection <key> --result <file|-> [--library <identity>] --dry-run
summaries write --collection <key> --result <file|-> [--library <identity>] --validation-token <token> --idempotency-key <key>
runs create [--library <identity>] [--mode incremental|full] [--root <key>] [--dry-run]
jobs next --run <runID> --worker <id> [--lease-seconds <n>]
jobs next-batch --run <runID> --worker <id> [--limit <1-100>] [--lease-seconds <n>]
jobs renew <jobID> --lease-token <token> [--lease-seconds <n>]
jobs submit <jobID> --lease-token <token> --result <file|-> [--dry-run] [--idempotency-key <key>]
jobs submit-batch --run <runID> --results <file|-> [--dry-run]
jobs fail <jobID> --lease-token <token> --reason <text> [--message <text>] [--retryable]
jobs release <jobID> --lease-token <token>
vault rebuild-index
skill install [--target <skills-dir>]
serve [--host 127.0.0.1] [--port 32119]
```

Always validate a job result with `--dry-run` before committing the byte-equivalent JSON. The application re-synchronizes Zotero before result submission and rejects stale jobs.

Batch processing leases up to 20 ready jobs by default; `--limit` accepts 1 through 100. Submit one batch envelope first with `--dry-run`, inspect every `accepted` and `rejected` entry, then commit the identical envelope without `--dry-run`. Continue requesting batches until `jobs=[]` and `done=true`; `jobs=[]` with `done=false` requires recovery or a later retry.

Direct Summary writes use the same rule: synchronize first, select an entry with `readyForUpdate=true`, dry-run the exact JSON, then commit it with the returned validation token and a stable idempotency key. Blocked collections reject writes. Direct writes modify only the portable vault.

## Exit codes

- `0`: success
- `2`: invalid arguments
- `3`: not found or ambiguous selection
- `4`: conflict or stale job
- `5`: Zotero unavailable or library identity unavailable
- `6`: vault/index error
- `7`: partial success
- `10`: internal error

In JSON mode, stdout contains one JSON value and diagnostics go to stderr. JSONL mode emits one result object per line for list responses.
