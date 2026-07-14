import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { IndexDatabase } from "../src/database.js";
import { PortableVault } from "../src/vault.js";
import { SnapshotBuilder } from "../src/snapshot.js";
import { Orchestrator } from "../src/orchestrator.js";
import type { CollectionDocument, LibraryDocument } from "../src/types.js";

describe("orchestrator", () => {
  it("requires dry-run before committing an immutable summary", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "orchestrator-"));
    const vault = new PortableVault(path.join(root, "data"));
    await vault.init();
    const db = new IndexDatabase(path.join(root, ".local", "index.sqlite3"));
    try {
      const library: LibraryDocument = {
        schemaVersion: "1.0",
        identity: "zotero:user:42",
        type: "user",
        id: 42,
        name: "Test",
        version: 1,
        syncedAt: "2026-01-01T00:00:00Z",
        verificationState: "verified",
      };
      const collection: CollectionDocument = {
        schemaVersion: "1.0",
        libraryIdentity: library.identity,
        key: "ROOT0001",
        version: 1,
        name: "Root",
        parentCollection: null,
        deleted: false,
        syncedAt: library.syncedAt,
      };
      db.upsertLibrary(library);
      db.upsertCollection(collection);
      await vault.writeLibrary(library);
      await vault.writeCollection(collection);
      const orchestrator = new Orchestrator(db, vault, new SnapshotBuilder(db));
      const created = orchestrator.createRun({
        libraryIdentity: library.identity,
        mode: "incremental",
      }) as { runID: string };
      const leased = orchestrator.nextJob({ runID: created.runID, workerID: "test" }) as {
        job: { job: { jobID: string; leaseToken: string; inputRevision: string } };
      };
      const job = leased.job.job;
      const result = {
        schemaVersion: "1.0",
        jobID: job.jobID,
        inputRevision: job.inputRevision,
        summary: {
          oneParagraphSummary: "A grounded summary of the available collection evidence.",
          mainThemes: ["Theme one", "Theme two"],
          childCollectionSummaries: [],
          openQuestions: ["What remains open?"],
        },
        generation: { model: "test", generatedAt: "2026-01-01T00:00:00Z" },
      };
      await expect(
        orchestrator.submit(job.jobID, { leaseToken: job.leaseToken, result }),
      ).rejects.toMatchObject({ code: "conflict" });
      expect(
        await orchestrator.submit(job.jobID, { leaseToken: job.leaseToken, result, dryRun: true }),
      ).toMatchObject({ operation: "validate-result" });
      expect(
        await orchestrator.submit(job.jobID, {
          leaseToken: job.leaseToken,
          result,
          idempotencyKey: "idem",
        }),
      ).toMatchObject({ operation: "commit-result" });
      expect(db.summaries(library.identity, collection.key)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("leases batches with a default limit of 20", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "orchestrator-limit-"));
    const vault = new PortableVault(path.join(root, "data"));
    await vault.init();
    const db = new IndexDatabase(path.join(root, ".local", "index.sqlite3"));
    try {
      const library: LibraryDocument = {
        schemaVersion: "1.0",
        identity: "zotero:user:42",
        type: "user",
        id: 42,
        name: "Test",
        version: 1,
        syncedAt: "2026-01-01T00:00:00Z",
        verificationState: "verified",
      };
      db.upsertLibrary(library);
      for (let index = 0; index < 22; index++)
        db.upsertCollection({
          schemaVersion: "1.0",
          libraryIdentity: library.identity,
          key: `LEAF${String(index).padStart(4, "0")}`,
          version: 1,
          name: `Leaf ${index}`,
          parentCollection: null,
          deleted: false,
          syncedAt: library.syncedAt,
        });
      const orchestrator = new Orchestrator(db, vault, new SnapshotBuilder(db));
      const created = orchestrator.createRun({ libraryIdentity: library.identity }) as {
        runID: string;
      };
      const first = orchestrator.nextJobs({ runID: created.runID, workerID: "batch" });
      expect(first).toMatchObject({ requestedLimit: 20, appliedLimit: 20, done: false });
      expect(first.jobs).toHaveLength(20);
      const second = orchestrator.nextJobs({ runID: created.runID, workerID: "batch", limit: 5 });
      expect(second.jobs).toHaveLength(2);
      expect(() =>
        orchestrator.nextJobs({ runID: created.runID, workerID: "batch", limit: 101 }),
      ).toThrow(expect.objectContaining({ code: "invalid-arguments" }));
    } finally {
      db.close();
    }
  });

  it("validates and commits independent jobs in batches until the run is complete", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "orchestrator-batch-"));
    const vault = new PortableVault(path.join(root, "data"));
    await vault.init();
    const db = new IndexDatabase(path.join(root, ".local", "index.sqlite3"));
    try {
      const library: LibraryDocument = {
        schemaVersion: "1.0",
        identity: "zotero:user:42",
        type: "user",
        id: 42,
        name: "Test",
        version: 1,
        syncedAt: "2026-01-01T00:00:00Z",
        verificationState: "verified",
      };
      const parent: CollectionDocument = {
        schemaVersion: "1.0",
        libraryIdentity: library.identity,
        key: "PARENT01",
        version: 1,
        name: "Parent",
        parentCollection: null,
        deleted: false,
        syncedAt: library.syncedAt,
      };
      db.upsertLibrary(library);
      db.upsertCollection(parent);
      for (let index = 0; index < 3; index++)
        db.upsertCollection({
          schemaVersion: "1.0",
          libraryIdentity: library.identity,
          key: `CHILD00${index}`,
          version: 1,
          name: `Child ${index}`,
          parentCollection: parent.key,
          deleted: false,
          syncedAt: library.syncedAt,
        });
      const snapshots = new SnapshotBuilder(db);
      const orchestrator = new Orchestrator(db, vault, snapshots);
      const created = orchestrator.createRun({ libraryIdentity: library.identity }) as {
        runID: string;
      };
      let waves = 0;
      for (; waves < 5; waves++) {
        const batch = orchestrator.nextJobs({ runID: created.runID, workerID: "batch-agent" });
        if (batch.done) break;
        expect(batch.jobs.length).toBeGreaterThan(0);
        const results = batch.jobs.map((input) => ({
          jobID: input.job.jobID,
          leaseToken: input.job.leaseToken!,
          result: {
            schemaVersion: "1.0",
            jobID: input.job.jobID,
            inputRevision: input.job.inputRevision,
            summary: {
              oneParagraphSummary: `Grounded summary for ${input.collection.name}.`,
              mainThemes: ["Theme one", "Theme two"],
              childCollectionSummaries: input.childSummaries.map((child) => ({
                collectionKey: child.collectionKey,
                name: child.name,
                summary: `Grounded child summary for ${child.name}.`,
              })),
              openQuestions: ["What remains open?"],
            },
            generation: { model: "test", generatedAt: "2026-01-01T00:00:00Z" },
          },
          idempotencyKey: `batch:${input.job.jobID}`,
        }));
        expect(
          await orchestrator.submitBatch(created.runID, { results, dryRun: true }),
        ).toMatchObject({ counts: { accepted: results.length, rejected: 0 } });
        expect(
          await orchestrator.submitBatch(created.runID, { results, dryRun: false }),
        ).toMatchObject({ counts: { accepted: results.length, rejected: 0 } });
      }
      expect(waves).toBe(2);
      expect(orchestrator.getRun(created.runID)).toMatchObject({ state: "complete" });
      expect(snapshots.build(library.identity).counts).toMatchObject({ current: 4 });
    } finally {
      db.close();
    }
  });

  it("isolates invalid entries during batch validation", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "orchestrator-partial-"));
    const vault = new PortableVault(path.join(root, "data"));
    await vault.init();
    const db = new IndexDatabase(path.join(root, ".local", "index.sqlite3"));
    try {
      const library: LibraryDocument = {
        schemaVersion: "1.0",
        identity: "zotero:user:42",
        type: "user",
        id: 42,
        name: "Test",
        version: 1,
        syncedAt: "2026-01-01T00:00:00Z",
        verificationState: "verified",
      };
      db.upsertLibrary(library);
      for (let index = 0; index < 2; index++)
        db.upsertCollection({
          schemaVersion: "1.0",
          libraryIdentity: library.identity,
          key: `ROOT000${index}`,
          version: 1,
          name: `Root ${index}`,
          parentCollection: null,
          deleted: false,
          syncedAt: library.syncedAt,
        });
      const orchestrator = new Orchestrator(db, vault, new SnapshotBuilder(db));
      const created = orchestrator.createRun({ libraryIdentity: library.identity }) as {
        runID: string;
      };
      const batch = orchestrator.nextJobs({ runID: created.runID, workerID: "batch-agent" });
      const results = batch.jobs.map((input, index) => ({
        jobID: input.job.jobID,
        leaseToken: input.job.leaseToken!,
        result: {
          schemaVersion: "1.0",
          jobID: input.job.jobID,
          inputRevision: input.job.inputRevision,
          summary: {
            oneParagraphSummary: "Grounded collection summary.",
            mainThemes: index ? ["Only one theme"] : ["Theme one", "Theme two"],
            childCollectionSummaries: [],
            openQuestions: ["What remains open?"],
          },
          generation: { model: "test", generatedAt: "2026-01-01T00:00:00Z" },
        },
        idempotencyKey: `partial:${input.job.jobID}`,
      }));
      const validation = await orchestrator.submitBatch(created.runID, { results, dryRun: true });
      expect(validation).toMatchObject({
        partialSuccess: true,
        counts: { submitted: 2, accepted: 1, rejected: 1 },
      });
      const acceptedID = validation.accepted[0]!.jobID as string;
      const accepted = results.find((entry) => entry.jobID === acceptedID)!;
      expect(await orchestrator.submitBatch(created.runID, { results: [accepted] })).toMatchObject({
        counts: { accepted: 1, rejected: 0 },
      });
      expect(db.summaries(library.identity)).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});
