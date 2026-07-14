import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { PortableVault } from "../src/vault.js";
import { IndexDatabase } from "../src/database.js";
import { SnapshotBuilder } from "../src/snapshot.js";
import { revision } from "../src/hash.js";
import { compactItem, itemSemanticRevision } from "../src/mirror.js";
import type {
  CollectionDocument,
  ItemDocument,
  LibraryDocument,
  SummaryDocument,
} from "../src/types.js";

const databases: IndexDatabase[] = [];
afterEach(() => {
  while (databases.length) databases.pop()!.close();
});

function library(): LibraryDocument {
  return {
    schemaVersion: "1.0",
    identity: "zotero:user:42",
    type: "user",
    id: 42,
    name: "Test",
    version: 5,
    syncedAt: "2026-01-01T00:00:00Z",
    verificationState: "verified",
  };
}

function collection(
  key: string,
  name: string,
  parentCollection: string | null,
): CollectionDocument {
  return {
    schemaVersion: "1.0",
    libraryIdentity: "zotero:user:42",
    key,
    version: 1,
    name,
    parentCollection,
    deleted: false,
    syncedAt: "2026-01-01T00:00:00Z",
  };
}

function item(collections: string[]): ItemDocument {
  const base = {
    key: "ITEM0001",
    itemType: "journalArticle",
    title: "Paper",
    abstract: "Grounded abstract",
    creators: [{ firstName: "Ada", lastName: "Lovelace" }],
    date: "2024",
    year: "2024",
    zoteroVersion: 1,
  };
  return {
    schemaVersion: "1.0",
    libraryIdentity: "zotero:user:42",
    key: base.key,
    version: 1,
    itemType: base.itemType,
    title: base.title,
    abstract: base.abstract,
    creators: base.creators,
    date: base.date,
    year: base.year,
    collections,
    deleted: false,
    contentRevision: itemSemanticRevision(base),
    syncedAt: "2026-01-01T00:00:00Z",
  };
}

function addCurrentSummary(
  db: IndexDatabase,
  builder: SnapshotBuilder,
  key: string,
): SummaryDocument {
  const snapshot = builder.build("zotero:user:42");
  const node = snapshot.nodes[key]!;
  const summary = {
    oneParagraphSummary: `Summary for ${node.name}.`,
    mainThemes: ["Theme one", "Theme two"],
    childCollectionSummaries: node.childCollectionKeys.map((childKey) => ({
      collectionKey: childKey,
      name: snapshot.nodes[childKey]!.name,
      summary: `Child summary for ${childKey}.`,
    })),
    openQuestions: ["What remains open?"],
  };
  const document: SummaryDocument = {
    schemaVersion: "1.0",
    libraryIdentity: "zotero:user:42",
    collectionKey: key,
    inputRevision: node.inputRevision,
    subtreeRevision: node.subtreeRevision,
    directItemsRevision: node.directItemsRevision,
    childrenRevision: node.childrenRevision,
    summaryRevision: revision(summary),
    summary,
    generation: { model: "test", generatedAt: "2026-01-01T00:00:00Z" },
    source: { type: "external-agent" },
    createdAt: "2026-01-01T00:00:00Z",
  };
  db.upsertSummary(document);
  return document;
}

describe("portable vault and snapshot", () => {
  it("ignores Zotero version changes in semantic item revisions", () => {
    const first = item(["ROOT0001"]);
    const second = compactItem({ ...first, version: 99 });
    expect(second.contentRevision).toBe(first.contentRevision);
  });

  it("writes canonical files and rebuilds the index", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "zotero-summary-test-"));
    const vault = new PortableVault(path.join(root, "data"));
    await vault.init();
    await vault.writeLibrary(library());
    await vault.writeCollection(collection("ROOT0001", "Root", null));
    await vault.writeItem(item(["ROOT0001"]));
    const text = await readFile(
      path.join(root, "data", "libraries", "zotero-user-42", "collections", "ROOT0001.json"),
      "utf8",
    );
    expect(text.endsWith("\n")).toBe(true);
    expect(text).not.toContain("\r");
    const db = new IndexDatabase(path.join(root, ".local", "index.sqlite3"));
    databases.push(db);
    expect(await db.rebuildFromVault(vault)).toMatchObject({
      libraries: 1,
      collections: 1,
      items: 1,
    });
    expect(new SnapshotBuilder(db).build("zotero:user:42").nodes.ROOT0001?.freshness).toBe("stale");
  });

  it("keeps a moved subtree semantic revision stable while changing ancestors", () => {
    const file = path.join(os.tmpdir(), `snapshot-${Date.now()}.sqlite3`);
    const db = new IndexDatabase(file);
    databases.push(db);
    db.upsertLibrary(library());
    db.upsertCollection(collection("PARENTA1", "Parent A", null));
    db.upsertCollection(collection("PARENTB1", "Parent B", null));
    db.upsertCollection(collection("CHILD001", "Child", "PARENTA1"));
    db.upsertItem(item(["CHILD001"]));
    const builder = new SnapshotBuilder(db);
    addCurrentSummary(db, builder, "CHILD001");
    addCurrentSummary(db, builder, "PARENTA1");
    addCurrentSummary(db, builder, "PARENTB1");
    const before = builder.build("zotero:user:42");
    const moved = collection("CHILD001", "Renamed Child", "PARENTB1");
    db.upsertCollection(moved);
    const after = builder.build("zotero:user:42");
    expect(after.nodes.CHILD001?.subtreeRevision).toBe(before.nodes.CHILD001?.subtreeRevision);
    expect(after.nodes.CHILD001?.inputRevision).toBe(before.nodes.CHILD001?.inputRevision);
    expect(after.nodes.PARENTA1?.subtreeRevision).not.toBe(before.nodes.PARENTA1?.subtreeRevision);
    expect(after.nodes.PARENTB1?.subtreeRevision).not.toBe(before.nodes.PARENTB1?.subtreeRevision);
    expect(after.nodes.CHILD001?.freshness).toBe("current");
    expect(after.nodes.PARENTA1?.freshness).toBe("stale");
    expect(after.nodes.PARENTB1?.freshness).toBe("stale");
  });

  it("keeps renamed collections current and projects current child names", () => {
    const file = path.join(os.tmpdir(), `rename-${Date.now()}.sqlite3`);
    const db = new IndexDatabase(file);
    databases.push(db);
    db.upsertLibrary(library());
    db.upsertCollection(collection("PARENTA1", "Parent", null));
    db.upsertCollection(collection("CHILD001", "Old name", "PARENTA1"));
    const builder = new SnapshotBuilder(db);
    addCurrentSummary(db, builder, "CHILD001");
    addCurrentSummary(db, builder, "PARENTA1");
    db.upsertCollection(collection("CHILD001", "New name", "PARENTA1"));
    const snapshot = builder.build("zotero:user:42");
    expect(snapshot.nodes.CHILD001?.freshness).toBe("current");
    expect(snapshot.nodes.PARENTA1?.freshness).toBe("current");
    expect(
      builder.presentSummary(snapshot, snapshot.nodes.PARENTA1!.selectedSummary!).summary
        .childCollectionSummaries[0]?.name,
    ).toBe("New name");
  });

  it("selects a compatible imported summary without regeneration", () => {
    const file = path.join(os.tmpdir(), `summary-${Date.now()}.sqlite3`);
    const db = new IndexDatabase(file);
    databases.push(db);
    db.upsertLibrary(library());
    db.upsertCollection(collection("ROOT0001", "Root", null));
    db.upsertItem(item(["ROOT0001"]));
    const builder = new SnapshotBuilder(db);
    const node = builder.build("zotero:user:42").nodes.ROOT0001!;
    const summary = {
      oneParagraphSummary: "Grounded collection summary.",
      mainThemes: ["Theme one", "Theme two"],
      childCollectionSummaries: [],
      openQuestions: ["Open question?"],
    };
    const document: SummaryDocument = {
      schemaVersion: "1.0",
      libraryIdentity: "zotero:user:42",
      collectionKey: "ROOT0001",
      inputRevision: "sha256:legacy",
      subtreeRevision: node.subtreeRevision,
      directItemsRevision: node.directItemsRevision,
      childrenRevision: node.childrenRevision,
      summaryRevision: revision(summary),
      summary,
      generation: { model: "external", generatedAt: "2026-01-01T00:00:00Z" },
      source: { type: "external-agent" },
      createdAt: "2026-01-01T00:00:00Z",
    };
    db.upsertSummary(document);
    const rebuilt = builder.build("zotero:user:42").nodes.ROOT0001!;
    expect(rebuilt.freshness).toBe("current");
    expect(rebuilt.summarySelection).toBe("compatible");
  });
});
