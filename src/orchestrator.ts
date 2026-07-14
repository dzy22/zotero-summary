import { randomUUID } from "node:crypto";
import { revision } from "./hash.js";
import { AppError } from "./errors.js";
import { validateModelResult } from "./model-contract.js";
import type { IndexDatabase } from "./database.js";
import type { PortableVault } from "./vault.js";
import type { SnapshotBuilder } from "./snapshot.js";
import type { JobRecord, RunRecord, Snapshot, SummaryDocument } from "./types.js";

function id(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll("-", "")}`;
}

export const DEFAULT_JOB_BATCH_LIMIT = 20;
export const MAX_JOB_BATCH_LIMIT = 100;

interface BatchSubmissionEntry {
  jobID: string;
  leaseToken: string;
  result: unknown;
  idempotencyKey?: string;
}

export class Orchestrator {
  readonly maxAttempts = 3;

  constructor(
    private readonly index: IndexDatabase,
    private readonly vault: PortableVault,
    private readonly snapshots: SnapshotBuilder,
  ) {}

  private snapshot(identity: string): Snapshot {
    return this.snapshots.build(identity);
  }

  private subtree(snapshot: Snapshot, root: string | null): string[] {
    if (!root) return Object.keys(snapshot.nodes);
    if (!snapshot.nodes[root])
      throw new AppError("not-found", "Collection not found", { collectionKey: root });
    const keys: string[] = [];
    const visit = (key: string) => {
      keys.push(key);
      for (const child of snapshot.nodes[key]!.childCollectionKeys) visit(child);
    };
    visit(root);
    return keys;
  }

  createRun(request: {
    libraryIdentity: string;
    mode?: "incremental" | "full";
    rootCollectionKey?: string | null;
    dryRun?: boolean;
  }) {
    const snapshot = this.snapshot(request.libraryIdentity);
    const mode = request.mode ?? "incremental";
    const root = request.rootCollectionKey ?? null;
    const keys = this.subtree(snapshot, root).filter(
      (key) => mode === "full" || snapshot.nodes[key]!.freshness !== "current",
    );
    const proposedTasks = keys
      .map((key) => {
        const node = snapshot.nodes[key]!;
        return {
          collectionKey: key,
          name: node.name,
          path: node.path,
          freshness: node.freshness,
          reasons: node.reasons,
        };
      })
      .sort(
        (a, b) => b.path.length - a.path.length || a.path.join("/").localeCompare(b.path.join("/")),
      );
    if (request.dryRun === true)
      return {
        schemaVersion: "1.0",
        ok: true,
        operation: "create-run",
        dryRun: true,
        mode,
        rootCollectionKey: root,
        proposedTasks,
      };
    const now = new Date().toISOString();
    const run: RunRecord = {
      runID: id("run"),
      libraryIdentity: request.libraryIdentity,
      mode,
      rootCollectionKey: root,
      state: "active",
      scheduledCollectionKeys: keys,
      latestJobByCollection: {},
      counters: {},
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };
    for (const key of keys) {
      const job: JobRecord = {
        jobID: id("job"),
        runID: run.runID,
        libraryIdentity: request.libraryIdentity,
        collectionKey: key,
        inputRevision: snapshot.nodes[key]!.inputRevision,
        state: "blocked",
        reasons: [],
        attempt: 0,
        leaseToken: null,
        leaseExpiresAt: null,
        workerID: null,
        validatedResultRevision: null,
        idempotencyKey: null,
        summaryRevision: null,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      run.latestJobByCollection[key] = job.jobID;
      this.index.saveJob(job);
    }
    this.synchronize(run, snapshot);
    this.index.audit("run-created", { runID: run.runID, mode, root, tasks: keys.length });
    return this.runJSON(run);
  }

  listRuns() {
    return {
      schemaVersion: "1.0",
      ok: true,
      runs: this.index.runs().map((run) => this.runJSON(run, false)),
    };
  }

  getRun(runID: string) {
    const run = this.requireRun(runID);
    this.synchronize(run, this.snapshot(run.libraryIdentity));
    return this.runJSON(run);
  }

  nextJob(request: { runID: string; workerID: string; leaseSeconds?: number }) {
    const batch = this.nextJobs({ ...request, limit: 1 });
    return { schemaVersion: "1.0", ok: true, job: batch.jobs[0] ?? null, run: batch.run };
  }

  nextJobs(request: { runID: string; workerID: string; leaseSeconds?: number; limit?: number }) {
    const run = this.requireRun(request.runID);
    const snapshot = this.snapshot(run.libraryIdentity);
    this.expireLeases(run);
    this.synchronize(run, snapshot);
    const limit = request.limit ?? DEFAULT_JOB_BATCH_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_JOB_BATCH_LIMIT) {
      throw new AppError(
        "invalid-arguments",
        `Batch limit must be an integer between 1 and ${MAX_JOB_BATCH_LIMIT}`,
        { limit, defaultLimit: DEFAULT_JOB_BATCH_LIMIT, maximumLimit: MAX_JOB_BATCH_LIMIT },
      );
    }
    const jobs = this.index
      .jobs(run.runID)
      .filter((job) => job.state === "ready")
      .sort((a, b) => {
        const left = snapshot.nodes[a.collectionKey]!;
        const right = snapshot.nodes[b.collectionKey]!;
        return (
          right.path.length - left.path.length ||
          left.path.join("/").localeCompare(right.path.join("/"))
        );
      })
      .slice(0, limit);
    const seconds = Math.max(60, Math.min(request.leaseSeconds ?? 600, 3600));
    for (const job of jobs) {
      job.state = "leased";
      job.attempt++;
      job.workerID = request.workerID;
      job.leaseToken = id("lease");
      job.leaseExpiresAt = new Date(Date.now() + seconds * 1000).toISOString();
      job.updatedAt = new Date().toISOString();
      this.index.saveJob(job);
    }
    this.synchronize(run, snapshot);
    const done = run.state === "complete";
    const emptyReason = jobs.length
      ? null
      : done
        ? "run-complete"
        : (run.counters.leased ?? 0) > 0
          ? "leases-outstanding"
          : (run.counters.failed ?? 0) > 0
            ? "failed-jobs"
            : (run.counters.blocked ?? 0) > 0
              ? "blocked-no-ready-jobs"
              : "no-ready-jobs";
    return {
      schemaVersion: "1.0",
      ok: true,
      operation: "lease-job-batch",
      runID: run.runID,
      requestedLimit: request.limit ?? DEFAULT_JOB_BATCH_LIMIT,
      appliedLimit: limit,
      jobs: jobs.map((job) => this.jobInput(job, snapshot)),
      done,
      emptyReason,
      retryable: !done && emptyReason === "leases-outstanding",
      run: this.runJSON(run, false),
    };
  }

  renew(jobID: string, leaseToken: string, leaseSeconds = 600) {
    const job = this.requireJob(jobID);
    this.requireLease(job, leaseToken);
    job.leaseExpiresAt = new Date(
      Date.now() + Math.max(60, Math.min(leaseSeconds, 3600)) * 1000,
    ).toISOString();
    job.updatedAt = new Date().toISOString();
    this.index.saveJob(job);
    return {
      schemaVersion: "1.0",
      ok: true,
      operation: "renew",
      jobID,
      leaseExpiresAt: job.leaseExpiresAt,
    };
  }

  release(jobID: string, leaseToken: string) {
    const job = this.requireJob(jobID);
    this.requireLease(job, leaseToken);
    job.state = "ready";
    job.leaseToken = null;
    job.leaseExpiresAt = null;
    job.workerID = null;
    job.updatedAt = new Date().toISOString();
    this.index.saveJob(job);
    const run = this.requireRun(job.runID);
    this.synchronize(run, this.snapshot(run.libraryIdentity));
    return { schemaVersion: "1.0", ok: true, operation: "release", jobID, state: job.state };
  }

  fail(
    jobID: string,
    leaseToken: string,
    request: { reason: string; message?: string; retryable?: boolean },
  ) {
    const job = this.requireJob(jobID);
    this.requireLease(job, leaseToken);
    job.lastError = {
      at: new Date().toISOString(),
      reason: request.reason,
      message: request.message ?? "",
      retryable: request.retryable === true,
    };
    job.state = request.retryable === true && job.attempt < this.maxAttempts ? "ready" : "failed";
    job.leaseToken = null;
    job.leaseExpiresAt = null;
    job.workerID = null;
    job.updatedAt = new Date().toISOString();
    this.index.saveJob(job);
    const run = this.requireRun(job.runID);
    this.synchronize(run, this.snapshot(run.libraryIdentity));
    return {
      schemaVersion: "1.0",
      ok: true,
      operation: "fail",
      jobID,
      state: job.state,
      lastError: job.lastError,
    };
  }

  async submit(
    jobID: string,
    request: { leaseToken: string; result: unknown; dryRun?: boolean; idempotencyKey?: string },
  ) {
    let job = this.requireJob(jobID);
    if (
      job.state === "committed" &&
      request.idempotencyKey &&
      request.idempotencyKey === job.idempotencyKey
    ) {
      return {
        schemaVersion: "1.0",
        ok: true,
        operation: "commit-result",
        idempotentReplay: true,
        jobID,
        summaryRevision: job.summaryRevision,
      };
    }
    this.requireLease(job, request.leaseToken);
    const snapshot = this.snapshot(job.libraryIdentity);
    const node = snapshot.nodes[job.collectionKey];
    if (!node || node.inputRevision !== job.inputRevision)
      throw new AppError("stale-job", "Job input no longer matches the collection", {
        jobInputRevision: job.inputRevision,
        currentInputRevision: node?.inputRevision ?? null,
      });
    const validated = validateModelResult(
      request.result,
      jobID,
      node,
      new Map(node.childCollectionKeys.map((key) => [key, snapshot.nodes[key]!.name])),
    );
    const resultRevision = revision(validated);
    if (request.dryRun === true) {
      job.validatedResultRevision = resultRevision;
      job.updatedAt = new Date().toISOString();
      this.index.saveJob(job);
      return {
        schemaVersion: "1.0",
        ok: true,
        operation: "validate-result",
        dryRun: true,
        jobID,
        inputRevision: job.inputRevision,
        resultRevision,
      };
    }
    if (job.validatedResultRevision !== resultRevision)
      throw new AppError("conflict", "Commit requires an identical successful dry-run result", {
        validatedResultRevision: job.validatedResultRevision,
        resultRevision,
      });
    const summaryRevision = revision(validated.summary);
    const document: SummaryDocument = {
      schemaVersion: "1.0",
      libraryIdentity: job.libraryIdentity,
      collectionKey: job.collectionKey,
      inputRevision: node.inputRevision,
      subtreeRevision: node.subtreeRevision,
      directItemsRevision: node.directItemsRevision,
      childrenRevision: node.childrenRevision,
      summaryRevision,
      summary: validated.summary,
      generation: validated.generation,
      source: { type: "generated" },
      createdAt: new Date().toISOString(),
    };
    await this.vault.writeSummary(document);
    this.index.upsertSummary(document);
    job = this.requireJob(jobID);
    job.state = "committed";
    job.summaryRevision = summaryRevision;
    job.idempotencyKey = request.idempotencyKey ?? `${jobID}:${summaryRevision}`;
    job.leaseToken = null;
    job.leaseExpiresAt = null;
    job.workerID = null;
    job.updatedAt = new Date().toISOString();
    this.index.saveJob(job);
    const run = this.requireRun(job.runID);
    this.synchronize(run, this.snapshot(run.libraryIdentity));
    this.index.audit("job-committed", {
      runID: run.runID,
      jobID,
      collectionKey: job.collectionKey,
      summaryRevision,
    });
    return {
      schemaVersion: "1.0",
      ok: true,
      operation: "commit-result",
      dryRun: false,
      jobID,
      summaryRevision,
      run: this.runJSON(run, false),
    };
  }

  async submitBatch(runID: string, request: { results: BatchSubmissionEntry[]; dryRun?: boolean }) {
    this.requireRun(runID);
    if (!Array.isArray(request.results) || !request.results.length)
      throw new AppError("invalid-arguments", "Batch submission requires at least one result");
    if (request.results.length > MAX_JOB_BATCH_LIMIT)
      throw new AppError(
        "invalid-arguments",
        `Batch submission cannot exceed ${MAX_JOB_BATCH_LIMIT} results`,
        { results: request.results.length, maximumLimit: MAX_JOB_BATCH_LIMIT },
      );
    const accepted: Array<Record<string, unknown>> = [];
    const rejected: Array<Record<string, unknown>> = [];
    const seen = new Set<string>();
    for (const entry of request.results) {
      if (!entry || typeof entry.jobID !== "string" || typeof entry.leaseToken !== "string") {
        rejected.push({
          jobID: typeof entry?.jobID === "string" ? entry.jobID : null,
          error: {
            code: "invalid-arguments",
            message: "Each batch entry requires jobID, leaseToken, and result",
            details: {},
            retryable: false,
          },
          recommendedAction: "correct-entry",
        });
        continue;
      }
      if (seen.has(entry.jobID)) {
        rejected.push({
          jobID: entry.jobID,
          error: {
            code: "invalid-arguments",
            message: "Duplicate jobID in batch",
            details: { jobID: entry.jobID },
            retryable: false,
          },
          recommendedAction: "remove-duplicate",
        });
        continue;
      }
      seen.add(entry.jobID);
      try {
        const job = this.requireJob(entry.jobID);
        if (job.runID !== runID)
          throw new AppError("conflict", "Batch job belongs to a different run", {
            expectedRunID: runID,
            actualRunID: job.runID,
            jobID: entry.jobID,
          });
        if (request.dryRun !== true && !entry.idempotencyKey)
          throw new AppError(
            "invalid-arguments",
            "Batch commit requires an idempotencyKey for every result",
            { jobID: entry.jobID },
          );
        const output = await this.submit(entry.jobID, {
          leaseToken: entry.leaseToken,
          result: entry.result,
          dryRun: request.dryRun === true,
          ...(entry.idempotencyKey ? { idempotencyKey: entry.idempotencyKey } : {}),
        });
        accepted.push({ jobID: entry.jobID, collectionKey: job.collectionKey, output });
      } catch (error) {
        const appError =
          error instanceof AppError
            ? error
            : new AppError(
                "internal-error",
                error instanceof Error ? error.message : String(error),
              );
        if (appError.code === "stale-job") {
          const staleJob = this.index.job(entry.jobID);
          if (staleJob?.state === "leased" && staleJob.leaseToken === entry.leaseToken) {
            try {
              this.release(entry.jobID, entry.leaseToken);
            } catch {
              /* the rejection remains actionable */
            }
          }
        }
        rejected.push({
          jobID: entry.jobID,
          error: {
            code: appError.code,
            message: appError.message,
            details: appError.details,
            retryable: appError.retryable,
          },
          recommendedAction:
            appError.code === "stale-job"
              ? "fetch-next-batch"
              : appError.code === "conflict"
                ? "correct-and-resubmit-or-release"
                : "correct-entry",
        });
      }
    }
    const refreshed = this.requireRun(runID);
    this.synchronize(refreshed, this.snapshot(refreshed.libraryIdentity));
    return {
      schemaVersion: "1.0",
      ok: true,
      operation: request.dryRun === true ? "validate-job-batch" : "commit-job-batch",
      dryRun: request.dryRun === true,
      partialSuccess: accepted.length > 0 && rejected.length > 0,
      counts: {
        submitted: request.results.length,
        accepted: accepted.length,
        rejected: rejected.length,
      },
      accepted,
      rejected,
      done: refreshed.state === "complete",
      run: this.runJSON(refreshed, false),
    };
  }

  private synchronize(run: RunRecord, snapshot: Snapshot): void {
    for (const key of run.scheduledCollectionKeys) {
      const job = this.index.job(run.latestJobByCollection[key]!);
      const node = snapshot.nodes[key];
      if (!job) continue;
      if (!node) {
        job.state = "blocked";
        job.reasons = ["collection-not-found"];
        this.index.saveJob(job);
        continue;
      }
      if (job.state === "committed" || job.state === "leased" || job.state === "failed") continue;
      if (run.mode === "incremental" && node.freshness === "current") {
        job.state = "committed";
        job.reasons = ["already-current"];
        job.summaryRevision = node.selectedSummary?.summaryRevision ?? null;
        job.updatedAt = new Date().toISOString();
        this.index.saveJob(job);
        continue;
      }
      if (job.inputRevision !== node.inputRevision) {
        job.state = "superseded";
        job.reasons = ["input-revision-changed"];
        job.updatedAt = new Date().toISOString();
        this.index.saveJob(job);
        const replacement: JobRecord = {
          ...job,
          jobID: id("job"),
          inputRevision: node.inputRevision,
          state: "blocked",
          reasons: [],
          attempt: 0,
          leaseToken: null,
          leaseExpiresAt: null,
          workerID: null,
          validatedResultRevision: null,
          idempotencyKey: null,
          summaryRevision: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          lastError: null,
        };
        run.latestJobByCollection[key] = replacement.jobID;
        this.index.saveJob(replacement);
        continue;
      }
      const pendingChildren = node.childCollectionKeys.filter((childKey) => {
        const childID = run.latestJobByCollection[childKey];
        if (childID) return this.index.job(childID)?.state !== "committed";
        return snapshot.nodes[childKey]?.freshness !== "current";
      });
      job.state = pendingChildren.length ? "blocked" : "ready";
      job.reasons = pendingChildren.map((childKey) => `waiting-for-child:${childKey}`);
      job.updatedAt = new Date().toISOString();
      this.index.saveJob(job);
    }
    const jobs = run.scheduledCollectionKeys
      .map((key) => this.index.job(run.latestJobByCollection[key]!))
      .filter((entry): entry is JobRecord => Boolean(entry));
    const counters: Record<string, number> = {
      total: jobs.length,
      ready: 0,
      blocked: 0,
      leased: 0,
      committed: 0,
      failed: 0,
      superseded: 0,
    };
    for (const job of jobs) counters[job.state] = (counters[job.state] ?? 0) + 1;
    run.counters = counters;
    run.updatedAt = new Date().toISOString();
    if (!jobs.length || counters.committed === jobs.length) {
      run.state = "complete";
      run.completedAt ??= new Date().toISOString();
    } else if (
      !counters.ready &&
      !counters.leased &&
      ((counters.blocked ?? 0) || (counters.failed ?? 0))
    )
      run.state = "blocked";
    else run.state = "active";
    this.index.saveRun(run);
  }

  private expireLeases(run: RunRecord): void {
    for (const job of this.index.jobs(run.runID)) {
      if (
        job.state === "leased" &&
        job.leaseExpiresAt &&
        Date.parse(job.leaseExpiresAt) <= Date.now()
      ) {
        job.state = job.attempt < this.maxAttempts ? "ready" : "failed";
        job.lastError = {
          at: new Date().toISOString(),
          reason: "lease-expired",
          retryable: job.state === "ready",
        };
        job.leaseToken = null;
        job.leaseExpiresAt = null;
        job.workerID = null;
        job.updatedAt = new Date().toISOString();
        this.index.saveJob(job);
      }
    }
  }

  private requireLease(job: JobRecord, token: string): void {
    if (job.state !== "leased")
      throw new AppError("conflict", "Job is not leased", { jobID: job.jobID, state: job.state });
    if (!token || token !== job.leaseToken)
      throw new AppError("conflict", "Lease token does not match", { jobID: job.jobID });
    if (!job.leaseExpiresAt || Date.parse(job.leaseExpiresAt) <= Date.now())
      throw new AppError("conflict", "Lease has expired", { jobID: job.jobID });
  }

  private requireRun(runID: string): RunRecord {
    const run = this.index.run(runID);
    if (!run) throw new AppError("not-found", "Run not found", { runID });
    return run;
  }

  private requireJob(jobID: string): JobRecord {
    const job = this.index.job(jobID);
    if (!job) throw new AppError("not-found", "Job not found", { jobID });
    return job;
  }

  private jobInput(job: JobRecord, snapshot: Snapshot) {
    const node = snapshot.nodes[job.collectionKey]!;
    return {
      schemaVersion: "1.0",
      job: {
        jobID: job.jobID,
        runID: job.runID,
        leaseToken: job.leaseToken,
        attempt: job.attempt,
        leaseExpiresAt: job.leaseExpiresAt,
        inputRevision: job.inputRevision,
      },
      collection: {
        key: node.collectionKey,
        name: node.name,
        path: node.path,
        summaryLevel: node.summaryLevel,
        directItemCount: node.directItems.length,
        childCollectionCount: node.childCollectionKeys.length,
      },
      directItems: node.directItems.map((item) => ({
        key: item.key,
        itemType: item.itemType,
        title: item.title,
        abstract: item.abstract,
        creators: item.creators,
        year: item.year,
        contentRevision: item.contentRevision,
        warnings: [
          !item.title ? "title-missing" : "",
          !item.abstract ? "abstract-missing" : "",
        ].filter(Boolean),
      })),
      childSummaries: node.childCollectionKeys.map((key) => ({
        collectionKey: key,
        name: snapshot.nodes[key]!.name,
        summaryRevision: snapshot.nodes[key]!.selectedSummary?.summaryRevision ?? null,
        summary: snapshot.nodes[key]!.selectedSummary?.summary ?? null,
      })),
      generationPolicy: {
        language: "en",
        oneParagraphWordRange: [60, 220],
        mainThemeCountRange: [2, 8],
        openQuestionCountRange: [1, 6],
        groundOnlyInProvidedInput: true,
      },
    };
  }

  private runJSON(run: RunRecord, includeTasks = true) {
    return {
      schemaVersion: "1.0",
      ok: true,
      ...run,
      tasks: includeTasks
        ? run.scheduledCollectionKeys
            .map((key) => this.index.job(run.latestJobByCollection[key]!))
            .filter(Boolean)
        : undefined,
    };
  }
}
