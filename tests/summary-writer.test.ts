import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { IndexDatabase } from "../src/database.js";
import { PortableVault } from "../src/vault.js";
import { SnapshotBuilder } from "../src/snapshot.js";
import { SummaryWriter } from "../src/summary-writer.js";
import type { CollectionDocument, LibraryDocument } from "../src/types.js";

describe("direct Summary writer", () => {
  it("requires an identical dry-run token and supports idempotent replay", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "summary-writer-"));
    const vault = new PortableVault(path.join(root, "data"));
    await vault.init();
    const db = new IndexDatabase(path.join(root, "local", "index.sqlite3"));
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
      const snapshots = new SnapshotBuilder(db);
      const inputRevision = snapshots.build(library.identity).nodes.ROOT0001!.inputRevision;
      const result = {
        schemaVersion: "1.0",
        inputRevision,
        summary: {
          oneParagraphSummary: "A grounded summary based on synchronized Zotero information.",
          mainThemes: ["Theme one", "Theme two"],
          childCollectionSummaries: [],
          openQuestions: ["What remains open?"],
        },
        generation: { model: "test-agent", generatedAt: "2026-01-01T00:00:00Z" },
        source: {
          type: "external-agent",
          references: [{ type: "zotero-note", key: "NOTE0001", version: 7 }],
        },
      };
      const writer = new SummaryWriter(db, vault, snapshots);
      const validation = (await writer.write({
        libraryIdentity: library.identity,
        collectionKey: collection.key,
        result,
        dryRun: true,
      })) as { validationToken: string };
      await expect(
        writer.write({
          libraryIdentity: library.identity,
          collectionKey: collection.key,
          result,
          dryRun: false,
          idempotencyKey: "same",
        }),
      ).rejects.toMatchObject({ code: "invalid-arguments" });
      const committed = await writer.write({
        libraryIdentity: library.identity,
        collectionKey: collection.key,
        result,
        dryRun: false,
        validationToken: validation.validationToken,
        idempotencyKey: "same",
      });
      expect(committed).toMatchObject({
        ok: true,
        operation: "write-summary",
        idempotentReplay: false,
        freshness: "current",
      });
      expect(
        await writer.write({
          libraryIdentity: library.identity,
          collectionKey: collection.key,
          result,
          dryRun: false,
          validationToken: validation.validationToken,
          idempotencyKey: "same",
        }),
      ).toMatchObject({ idempotentReplay: true });
      expect(db.summaries(library.identity, collection.key)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("rejects blocked parents and becomes current only through bottom-up writes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "summary-bottom-up-"));
    const vault = new PortableVault(path.join(root, "data"));
    await vault.init();
    const db = new IndexDatabase(path.join(root, "local", "index.sqlite3"));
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
      const child: CollectionDocument = {
        schemaVersion: "1.0",
        libraryIdentity: library.identity,
        key: "CHILD001",
        version: 1,
        name: "Child",
        parentCollection: parent.key,
        deleted: false,
        syncedAt: library.syncedAt,
      };
      db.upsertLibrary(library);
      db.upsertCollection(parent);
      db.upsertCollection(child);
      const snapshots = new SnapshotBuilder(db);
      const writer = new SummaryWriter(db, vault, snapshots);
      const makeResult = (collectionKey: string) => {
        const snapshot = snapshots.build(library.identity);
        const node = snapshot.nodes[collectionKey]!;
        return {
          schemaVersion: "1.0" as const,
          inputRevision: node.inputRevision,
          summary: {
            oneParagraphSummary: `Summary for ${node.name}.`,
            mainThemes: ["Theme one", "Theme two"],
            childCollectionSummaries: node.childCollectionKeys.map((key) => ({
              collectionKey: key,
              name: snapshot.nodes[key]!.name,
              summary: `Summary of ${snapshot.nodes[key]!.name}.`,
            })),
            openQuestions: ["What remains open?"],
          },
          generation: { model: "test-agent", generatedAt: "2026-01-01T00:00:00Z" },
          source: { type: "external-agent" as const },
        };
      };
      await expect(
        writer.write({
          libraryIdentity: library.identity,
          collectionKey: parent.key,
          result: makeResult(parent.key),
          dryRun: true,
        }),
      ).rejects.toMatchObject({ code: "conflict" });
      const childResult = makeResult(child.key);
      const childValidation = (await writer.write({
        libraryIdentity: library.identity,
        collectionKey: child.key,
        result: childResult,
        dryRun: true,
      })) as { validationToken: string };
      await writer.write({
        libraryIdentity: library.identity,
        collectionKey: child.key,
        result: childResult,
        dryRun: false,
        validationToken: childValidation.validationToken,
        idempotencyKey: "child",
      });
      expect(snapshots.build(library.identity).nodes[parent.key]?.freshness).toBe("stale");
      const parentResult = makeResult(parent.key);
      const parentValidation = (await writer.write({
        libraryIdentity: library.identity,
        collectionKey: parent.key,
        result: parentResult,
        dryRun: true,
      })) as { validationToken: string };
      await expect(
        writer.write({
          libraryIdentity: library.identity,
          collectionKey: parent.key,
          result: parentResult,
          dryRun: false,
          validationToken: parentValidation.validationToken,
          idempotencyKey: "parent",
        }),
      ).resolves.toMatchObject({ freshness: "current" });
      expect(snapshots.build(library.identity).nodes[parent.key]?.freshness).toBe("current");
    } finally {
      db.close();
    }
  });
});
