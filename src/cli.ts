#!/usr/bin/env node
import { Command } from "commander";
import { readFile } from "node:fs/promises";
import { stdin as input, stdout, stderr } from "node:process";
import { Application } from "./application.js";
import { AppError } from "./errors.js";
import { startServer } from "./server.js";

const program = new Command();
program
  .name("zotero-summary")
  .description("Read-only Zotero sync with portable Summary reads/writes and a local web UI")
  .version("0.1.0")
  .option("--data-dir <path>", "portable vault directory")
  .option("--local-dir <path>", "device-local index directory")
  .option("--json", "machine-readable JSON output")
  .option("--jsonl", "machine-readable JSON Lines output");

function output(value: unknown): void {
  const options = program.opts<{ json?: boolean; jsonl?: boolean }>();
  if (options.jsonl && value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    const list = Object.values(object).find(Array.isArray) as unknown[] | undefined;
    if (list) {
      for (const entry of list) stdout.write(`${JSON.stringify(entry)}\n`);
      return;
    }
  }
  stdout.write(`${JSON.stringify(value, null, options.json ? 2 : 2)}\n`);
}

async function createApp(): Promise<Application> {
  const options = program.opts<{ dataDir?: string; localDir?: string }>();
  return Application.create({
    ...(options.dataDir ? { dataDir: options.dataDir } : {}),
    ...(options.localDir ? { localDir: options.localDir } : {}),
  });
}

async function readJSONInput(file: string): Promise<unknown> {
  const content =
    file === "-"
      ? await new Promise<string>((resolve, reject) => {
          let value = "";
          input.setEncoding("utf8");
          input.on("data", (chunk) => (value += chunk));
          input.on("end", () => resolve(value));
          input.on("error", reject);
        })
      : await readFile(file, "utf8");
  return JSON.parse(content) as unknown;
}

function batchResults(
  value: unknown,
): Array<{ jobID: string; leaseToken: string; result: unknown; idempotencyKey?: string }> {
  if (
    !value ||
    typeof value !== "object" ||
    (value as { schemaVersion?: unknown }).schemaVersion !== "1.0" ||
    !Array.isArray((value as { results?: unknown }).results)
  ) {
    throw new AppError(
      "invalid-arguments",
      "Batch result file must use schemaVersion 1.0 and contain a results array",
    );
  }
  return (value as { results: unknown[] }).results.map((value) => {
    const entry = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
    return {
      jobID: typeof entry.jobID === "string" ? entry.jobID : "",
      leaseToken: typeof entry.leaseToken === "string" ? entry.leaseToken : "",
      result: entry.result,
      ...(typeof entry.idempotencyKey === "string" && entry.idempotencyKey
        ? { idempotencyKey: entry.idempotencyKey }
        : {}),
    };
  });
}

function action<T extends unknown[]>(handler: (app: Application, ...args: T) => unknown) {
  return async (...args: T) => {
    const app = await createApp();
    try {
      output(await handler(app, ...args));
    } finally {
      app.close();
    }
  };
}

program
  .command("status")
  .description("Show vault, index, and verification status")
  .action(action((app) => app.status()));

program
  .command("serve")
  .description("Start the loopback web service")
  .option("--host <host>", "loopback host", "127.0.0.1")
  .option("--port <port>", "port", "32119")
  .action(async (options: { host: string; port: string }) => {
    const app = await createApp();
    const server = await startServer(app, { host: options.host, port: Number(options.port) });
    stdout.write(`Zotero Summary listening at http://${options.host}:${options.port}\n`);
    const shutdown = async () => {
      await server.close();
      app.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  });

const libraries = program.command("libraries");
libraries
  .command("list")
  .action(action((app) => ({ schemaVersion: "1.0", ok: true, libraries: app.index.libraries() })));

const collections = program.command("collections");
collections
  .command("tree")
  .option("--library <identity>")
  .option("--root <key>")
  .option("--without-items")
  .action(
    action((app, options: { library?: string; root?: string; withoutItems?: boolean }) =>
      app.tree(options.library, options.root, !options.withoutItems),
    ),
  );
collections
  .command("show <key>")
  .option("--library <identity>")
  .action(
    action((app, key: string, options: { library?: string }) =>
      app.collection(key, options.library),
    ),
  );
collections
  .command("search <query>")
  .option("--library <identity>")
  .action(
    action((app, query: string, options: { library?: string }) =>
      app.searchCollections(query, options.library),
    ),
  );

const items = program.command("items");
items
  .command("show <key>")
  .option("--library <identity>")
  .action(
    action((app, key: string, options: { library?: string }) => app.item(key, options.library)),
  );
items
  .command("list")
  .requiredOption("--collection <key>")
  .option("--library <identity>")
  .action(
    action((app, options: { collection: string; library?: string }) =>
      app.itemsForCollection(options.collection, options.library),
    ),
  );
items
  .command("search <query>")
  .option("--library <identity>")
  .option("--type <itemType>")
  .action(
    action((app, query: string, options: { library?: string; type?: string }) =>
      app.searchItems(query, {
        ...(options.library ? { libraryIdentity: options.library } : {}),
        ...(options.type ? { itemType: options.type } : {}),
      }),
    ),
  );

const summaries = program.command("summaries");
summaries
  .command("get")
  .requiredOption("--collection <key>")
  .option("--library <identity>")
  .option("--revision <hash>")
  .action(
    action((app, options: { collection: string; library?: string; revision?: string }) =>
      app.summary(options.collection, options.library, options.revision),
    ),
  );
summaries
  .command("history")
  .requiredOption("--collection <key>")
  .option("--library <identity>")
  .action(
    action((app, options: { collection: string; library?: string }) =>
      app.summaryHistory(options.collection, options.library),
    ),
  );
summaries
  .command("search <query>")
  .option("--library <identity>")
  .action(
    action((app, query: string, options: { library?: string }) =>
      app.searchSummaries(query, options.library),
    ),
  );
summaries
  .command("status")
  .option("--library <identity>")
  .option("--root <key>")
  .action(
    action((app, options: { library?: string; root?: string }) =>
      app.summaryStatus(options.library, options.root),
    ),
  );
summaries
  .command("context")
  .requiredOption("--collection <key>")
  .option("--library <identity>")
  .option("--include-items", "include direct items", true)
  .option("--include-children", "include child summaries", true)
  .option("--max-items <n>", "maximum direct items", "50")
  .action(
    action(
      (
        app,
        options: {
          collection: string;
          library?: string;
          includeItems: boolean;
          includeChildren: boolean;
          maxItems: string;
        },
      ) =>
        app.context(options.collection, {
          ...(options.library ? { libraryIdentity: options.library } : {}),
          includeItems: options.includeItems,
          includeChildren: options.includeChildren,
          maxItems: Number(options.maxItems),
        }),
    ),
  );
summaries
  .command("write")
  .requiredOption("--collection <key>")
  .requiredOption("--result <file>")
  .option("--library <identity>")
  .option("--dry-run", "validate and return a token without writing")
  .option("--validation-token <token>")
  .option("--idempotency-key <key>")
  .action(
    action(
      async (
        app,
        options: {
          collection: string;
          result: string;
          library?: string;
          dryRun?: boolean;
          validationToken?: string;
          idempotencyKey?: string;
        },
      ) =>
        app.writeSummary({
          ...(options.library ? { libraryIdentity: options.library } : {}),
          collectionKey: options.collection,
          result: await readJSONInput(options.result),
          dryRun: options.dryRun === true,
          ...(options.validationToken ? { validationToken: options.validationToken } : {}),
          ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
        }),
    ),
  );

const sync = program.command("sync");
sync
  .command("plan")
  .option("--full")
  .option("--library <identity>")
  .action(
    action((app, options: { full?: boolean; library?: string }) =>
      app.sync.plan({
        ...(options.full !== undefined ? { full: options.full } : {}),
        ...(options.library ? { libraryIdentity: options.library } : {}),
      }),
    ),
  );
sync
  .command("run")
  .option("--full")
  .option("--library <identity>")
  .action(
    action((app, options: { full?: boolean; library?: string }) =>
      app.syncRun({
        ...(options.full !== undefined ? { full: options.full } : {}),
        ...(options.library ? { libraryIdentity: options.library } : {}),
      }),
    ),
  );
sync
  .command("status")
  .option("--library <identity>")
  .action(
    action((app, options: { library?: string }) => {
      const identity = app.resolveLibrary(options.library);
      return {
        schemaVersion: "1.0",
        ok: true,
        libraryIdentity: identity,
        syncState: app.index.syncState(identity),
      };
    }),
  );

const runs = program.command("runs");
runs
  .command("create")
  .option("--library <identity>")
  .option("--mode <mode>", "incremental or full", "incremental")
  .option("--root <key>")
  .option("--dry-run")
  .action(
    action((app, options: { library?: string; mode: string; root?: string; dryRun?: boolean }) => {
      if (options.mode !== "incremental" && options.mode !== "full")
        throw new AppError("invalid-arguments", "Mode must be incremental or full");
      return app.orchestrator.createRun({
        libraryIdentity: app.resolveLibrary(options.library),
        mode: options.mode,
        ...(options.root ? { rootCollectionKey: options.root } : {}),
        dryRun: options.dryRun === true,
      });
    }),
  );
runs.command("list").action(action((app) => app.orchestrator.listRuns()));
runs.command("show <runID>").action(action((app, runID: string) => app.orchestrator.getRun(runID)));

const jobs = program.command("jobs");
jobs
  .command("next")
  .requiredOption("--run <runID>")
  .requiredOption("--worker <id>")
  .option("--lease-seconds <n>", "seconds", "600")
  .action(
    action((app, options: { run: string; worker: string; leaseSeconds: string }) =>
      app.orchestrator.nextJob({
        runID: options.run,
        workerID: options.worker,
        leaseSeconds: Number(options.leaseSeconds),
      }),
    ),
  );
jobs
  .command("next-batch")
  .requiredOption("--run <runID>")
  .requiredOption("--worker <id>")
  .option("--limit <n>", "maximum jobs in this batch", "20")
  .option("--lease-seconds <n>", "seconds", "600")
  .action(
    action((app, options: { run: string; worker: string; limit: string; leaseSeconds: string }) =>
      app.orchestrator.nextJobs({
        runID: options.run,
        workerID: options.worker,
        limit: Number(options.limit),
        leaseSeconds: Number(options.leaseSeconds),
      }),
    ),
  );
jobs
  .command("renew <jobID>")
  .requiredOption("--lease-token <token>")
  .option("--lease-seconds <n>", "seconds", "600")
  .action(
    action((app, jobID: string, options: { leaseToken: string; leaseSeconds: string }) =>
      app.orchestrator.renew(jobID, options.leaseToken, Number(options.leaseSeconds)),
    ),
  );
jobs
  .command("release <jobID>")
  .requiredOption("--lease-token <token>")
  .action(
    action((app, jobID: string, options: { leaseToken: string }) =>
      app.orchestrator.release(jobID, options.leaseToken),
    ),
  );
jobs
  .command("fail <jobID>")
  .requiredOption("--lease-token <token>")
  .requiredOption("--reason <text>")
  .option("--message <text>")
  .option("--retryable")
  .action(
    action(
      (
        app,
        jobID: string,
        options: { leaseToken: string; reason: string; message?: string; retryable?: boolean },
      ) => app.orchestrator.fail(jobID, options.leaseToken, options),
    ),
  );
jobs
  .command("submit <jobID>")
  .requiredOption("--lease-token <token>")
  .requiredOption("--result <file>")
  .option("--dry-run")
  .option("--idempotency-key <key>")
  .action(
    action(
      async (
        app,
        jobID: string,
        options: { leaseToken: string; result: string; dryRun?: boolean; idempotencyKey?: string },
      ) => {
        return app.submitJob(jobID, {
          leaseToken: options.leaseToken,
          result: await readJSONInput(options.result),
          dryRun: options.dryRun === true,
          ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
        });
      },
    ),
  );
jobs
  .command("submit-batch")
  .requiredOption("--run <runID>")
  .requiredOption("--results <file>")
  .option("--dry-run")
  .action(
    action(async (app, options: { run: string; results: string; dryRun?: boolean }) =>
      app.submitJobBatch(options.run, {
        results: batchResults(await readJSONInput(options.results)),
        dryRun: options.dryRun === true,
      }),
    ),
  );

const vault = program.command("vault");
vault.command("verify").action(action((app) => app.vault.verify()));
vault.command("rebuild-index").action(
  action(async (app) => ({
    schemaVersion: "1.0",
    ok: true,
    ...(await app.index.rebuildFromVault(app.vault)),
  })),
);

const skill = program.command("skill");
skill
  .command("path")
  .action(action((app) => ({ schemaVersion: "1.0", ok: true, path: app.skillPath() })));
skill
  .command("install")
  .option("--target <skills-dir>")
  .action(
    action(async (app, options: { target?: string }) => ({
      schemaVersion: "1.0",
      ok: true,
      installedAt: await app.installSkill(options.target),
    })),
  );
skill.command("validate").action(action((app) => app.validateSkill()));

program.parseAsync().catch((error: unknown) => {
  const appError =
    error instanceof AppError
      ? error
      : new AppError("internal-error", error instanceof Error ? error.message : String(error));
  const machine =
    program.opts<{ json?: boolean; jsonl?: boolean }>().json ||
    program.opts<{ json?: boolean; jsonl?: boolean }>().jsonl;
  (machine ? stdout : stderr).write(`${JSON.stringify(appError.json(), null, 2)}\n`);
  process.exitCode = appError.exitCode();
});
