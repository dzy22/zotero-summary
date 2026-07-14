import { mkdirSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type {
  CollectionDocument,
  ItemDocument,
  JobRecord,
  LibraryDocument,
  ManualDocument,
  RunRecord,
  SummaryDocument,
} from "./types.js";
import type { PortableVault } from "./vault.js";
import { compactCollection, compactItem, isSummaryItemType } from "./mirror.js";

export class IndexDatabase {
  readonly db: Database.Database;

  constructor(file: string) {
    mkdirSync(path.dirname(file), { recursive: true });
    this.db = new Database(file);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS libraries (
        identity TEXT PRIMARY KEY,
        version INTEGER NOT NULL,
        name TEXT NOT NULL,
        verification_state TEXT NOT NULL,
        synced_at TEXT NOT NULL,
        document TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS collections (
        library_identity TEXT NOT NULL,
        key TEXT NOT NULL,
        version INTEGER NOT NULL,
        name TEXT NOT NULL,
        parent_key TEXT,
        deleted INTEGER NOT NULL,
        document TEXT NOT NULL,
        PRIMARY KEY (library_identity, key)
      );
      CREATE INDEX IF NOT EXISTS collections_parent_idx ON collections(library_identity, parent_key);
      CREATE TABLE IF NOT EXISTS items (
        library_identity TEXT NOT NULL,
        key TEXT NOT NULL,
        version INTEGER NOT NULL,
        item_type TEXT NOT NULL,
        title TEXT NOT NULL,
        abstract TEXT,
        deleted INTEGER NOT NULL,
        document TEXT NOT NULL,
        PRIMARY KEY (library_identity, key)
      );
      CREATE TABLE IF NOT EXISTS collection_items (
        library_identity TEXT NOT NULL,
        collection_key TEXT NOT NULL,
        item_key TEXT NOT NULL,
        PRIMARY KEY (library_identity, collection_key, item_key)
      );
      CREATE INDEX IF NOT EXISTS collection_items_item_idx ON collection_items(library_identity, item_key);
      CREATE TABLE IF NOT EXISTS summary_versions (
        library_identity TEXT NOT NULL,
        collection_key TEXT NOT NULL,
        input_revision TEXT NOT NULL,
        summary_revision TEXT NOT NULL,
        generated_at TEXT NOT NULL,
        document TEXT NOT NULL,
        PRIMARY KEY (library_identity, collection_key, input_revision, summary_revision)
      );
      CREATE TABLE IF NOT EXISTS manual_versions (
        library_identity TEXT NOT NULL,
        collection_key TEXT NOT NULL,
        manual_revision TEXT NOT NULL,
        created_at TEXT NOT NULL,
        document TEXT NOT NULL,
        PRIMARY KEY (library_identity, collection_key, manual_revision)
      );
      CREATE TABLE IF NOT EXISTS summary_write_validations (
        token TEXT PRIMARY KEY,
        library_identity TEXT NOT NULL,
        collection_key TEXT NOT NULL,
        input_revision TEXT NOT NULL,
        result_revision TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS summary_write_commits (
        idempotency_key TEXT PRIMARY KEY,
        library_identity TEXT NOT NULL,
        collection_key TEXT NOT NULL,
        result_revision TEXT NOT NULL,
        summary_revision TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sync_state (
        library_identity TEXT PRIMARY KEY,
        library_version INTEGER NOT NULL,
        last_sync_at TEXT NOT NULL,
        verification_state TEXT NOT NULL,
        last_error TEXT
      );
      CREATE TABLE IF NOT EXISTS runs (
        run_id TEXT PRIMARY KEY,
        library_identity TEXT NOT NULL,
        created_at TEXT NOT NULL,
        state TEXT NOT NULL,
        document TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS jobs (
        job_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        collection_key TEXT NOT NULL,
        state TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        document TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS jobs_run_idx ON jobs(run_id);
      CREATE TABLE IF NOT EXISTS audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        type TEXT NOT NULL,
        details TEXT NOT NULL
      );
    `);
    this.db
      .prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (1, ?)")
      .run(new Date().toISOString());
    if (!this.db.prepare("SELECT 1 FROM schema_migrations WHERE version=2").get()) {
      this.db.exec("DROP TABLE IF EXISTS migration_records");
      this.db
        .prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (2, ?)")
        .run(new Date().toISOString());
    }
  }

  upsertLibrary(document: LibraryDocument): void {
    this.db
      .prepare(`
      INSERT INTO libraries(identity, version, name, verification_state, synced_at, document)
      VALUES (@identity, @version, @name, @verificationState, @syncedAt, @document)
      ON CONFLICT(identity) DO UPDATE SET version=excluded.version, name=excluded.name,
        verification_state=excluded.verification_state, synced_at=excluded.synced_at, document=excluded.document
    `)
      .run({ ...document, document: JSON.stringify(document) });
  }

  upsertCollection(document: CollectionDocument): void {
    document = compactCollection(document);
    this.db
      .prepare(`
      INSERT INTO collections(library_identity, key, version, name, parent_key, deleted, document)
      VALUES (@libraryIdentity, @key, @version, @name, @parentCollection, @deleted, @json)
      ON CONFLICT(library_identity, key) DO UPDATE SET version=excluded.version, name=excluded.name,
        parent_key=excluded.parent_key, deleted=excluded.deleted, document=excluded.document
    `)
      .run({ ...document, deleted: document.deleted ? 1 : 0, json: JSON.stringify(document) });
  }

  upsertItem(document: ItemDocument): void {
    document = compactItem(document);
    const transaction = this.db.transaction(() => {
      this.db
        .prepare(`
        INSERT INTO items(library_identity, key, version, item_type, title, abstract, deleted, document)
        VALUES (@libraryIdentity, @key, @version, @itemType, @title, @abstract, @deleted, @json)
        ON CONFLICT(library_identity, key) DO UPDATE SET version=excluded.version, item_type=excluded.item_type,
          title=excluded.title, abstract=excluded.abstract, deleted=excluded.deleted, document=excluded.document
      `)
        .run({ ...document, deleted: document.deleted ? 1 : 0, json: JSON.stringify(document) });
      this.db
        .prepare("DELETE FROM collection_items WHERE library_identity=? AND item_key=?")
        .run(document.libraryIdentity, document.key);
      const insert = this.db.prepare(
        "INSERT OR IGNORE INTO collection_items(library_identity, collection_key, item_key) VALUES (?, ?, ?)",
      );
      if (!document.deleted)
        for (const key of document.collections)
          insert.run(document.libraryIdentity, key, document.key);
    });
    transaction();
  }

  removeItem(libraryIdentity: string, key: string): void {
    this.db.transaction(() => {
      this.db
        .prepare("DELETE FROM collection_items WHERE library_identity=? AND item_key=?")
        .run(libraryIdentity, key);
      this.db
        .prepare("DELETE FROM items WHERE library_identity=? AND key=?")
        .run(libraryIdentity, key);
    })();
  }

  upsertSummary(document: SummaryDocument): void {
    this.db
      .prepare(`
      INSERT OR IGNORE INTO summary_versions(library_identity, collection_key, input_revision, summary_revision, generated_at, document)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
      .run(
        document.libraryIdentity,
        document.collectionKey,
        document.inputRevision,
        document.summaryRevision,
        document.generation.generatedAt,
        JSON.stringify(document),
      );
  }

  upsertManual(document: ManualDocument): void {
    this.db
      .prepare(`
      INSERT OR IGNORE INTO manual_versions(library_identity, collection_key, manual_revision, created_at, document)
      VALUES (?, ?, ?, ?, ?)
    `)
      .run(
        document.libraryIdentity,
        document.collectionKey,
        document.manualRevision,
        document.createdAt,
        JSON.stringify(document),
      );
  }

  libraries(): LibraryDocument[] {
    return this.db
      .prepare("SELECT document FROM libraries ORDER BY identity")
      .all()
      .map((row) => JSON.parse((row as { document: string }).document) as LibraryDocument);
  }

  library(identity: string): LibraryDocument | null {
    const row = this.db.prepare("SELECT document FROM libraries WHERE identity=?").get(identity) as
      | { document: string }
      | undefined;
    return row ? (JSON.parse(row.document) as LibraryDocument) : null;
  }

  collections(identity: string, includeDeleted = false): CollectionDocument[] {
    const rows = this.db
      .prepare(
        `SELECT document FROM collections WHERE library_identity=? ${includeDeleted ? "" : "AND deleted=0"} ORDER BY name, key`,
      )
      .all(identity);
    return rows.map(
      (row) => JSON.parse((row as { document: string }).document) as CollectionDocument,
    );
  }

  collection(identity: string, key: string): CollectionDocument | null {
    const row = this.db
      .prepare("SELECT document FROM collections WHERE library_identity=? AND key=?")
      .get(identity, key) as { document: string } | undefined;
    return row ? (JSON.parse(row.document) as CollectionDocument) : null;
  }

  items(identity: string, includeDeleted = false): ItemDocument[] {
    const rows = this.db
      .prepare(
        `SELECT document FROM items WHERE library_identity=? ${includeDeleted ? "" : "AND deleted=0"} ORDER BY title, key`,
      )
      .all(identity);
    return rows.map((row) => JSON.parse((row as { document: string }).document) as ItemDocument);
  }

  item(identity: string, key: string): ItemDocument | null {
    const row = this.db
      .prepare("SELECT document FROM items WHERE library_identity=? AND key=?")
      .get(identity, key) as { document: string } | undefined;
    return row ? (JSON.parse(row.document) as ItemDocument) : null;
  }

  summaries(identity: string, collectionKey?: string): SummaryDocument[] {
    const rows = collectionKey
      ? this.db
          .prepare(
            "SELECT document FROM summary_versions WHERE library_identity=? AND collection_key=? ORDER BY generated_at DESC, summary_revision DESC",
          )
          .all(identity, collectionKey)
      : this.db
          .prepare(
            "SELECT document FROM summary_versions WHERE library_identity=? ORDER BY generated_at DESC, summary_revision DESC",
          )
          .all(identity);
    return rows.map((row) => JSON.parse((row as { document: string }).document) as SummaryDocument);
  }

  manuals(identity: string, collectionKey: string): ManualDocument[] {
    return this.db
      .prepare(
        "SELECT document FROM manual_versions WHERE library_identity=? AND collection_key=? ORDER BY created_at DESC, manual_revision DESC",
      )
      .all(identity, collectionKey)
      .map((row) => JSON.parse((row as { document: string }).document) as ManualDocument);
  }

  saveWriteValidation(record: {
    token: string;
    libraryIdentity: string;
    collectionKey: string;
    inputRevision: string;
    resultRevision: string;
    expiresAt: string;
  }): void {
    this.db
      .prepare(`INSERT INTO summary_write_validations(token, library_identity, collection_key, input_revision, result_revision, expires_at, used)
      VALUES (?, ?, ?, ?, ?, ?, 0)`)
      .run(
        record.token,
        record.libraryIdentity,
        record.collectionKey,
        record.inputRevision,
        record.resultRevision,
        record.expiresAt,
      );
  }

  writeValidation(token: string): {
    token: string;
    libraryIdentity: string;
    collectionKey: string;
    inputRevision: string;
    resultRevision: string;
    expiresAt: string;
    used: boolean;
  } | null {
    const row = this.db
      .prepare(`SELECT token, library_identity, collection_key, input_revision, result_revision, expires_at, used
      FROM summary_write_validations WHERE token=?`)
      .get(token) as
      | {
          token: string;
          library_identity: string;
          collection_key: string;
          input_revision: string;
          result_revision: string;
          expires_at: string;
          used: number;
        }
      | undefined;
    return row
      ? {
          token: row.token,
          libraryIdentity: row.library_identity,
          collectionKey: row.collection_key,
          inputRevision: row.input_revision,
          resultRevision: row.result_revision,
          expiresAt: row.expires_at,
          used: row.used === 1,
        }
      : null;
  }

  consumeWriteValidation(token: string): void {
    this.db.prepare("UPDATE summary_write_validations SET used=1 WHERE token=?").run(token);
  }

  writeCommit(idempotencyKey: string): {
    libraryIdentity: string;
    collectionKey: string;
    resultRevision: string;
    summaryRevision: string;
  } | null {
    const row = this.db
      .prepare(`SELECT library_identity, collection_key, result_revision, summary_revision
      FROM summary_write_commits WHERE idempotency_key=?`)
      .get(idempotencyKey) as
      | {
          library_identity: string;
          collection_key: string;
          result_revision: string;
          summary_revision: string;
        }
      | undefined;
    return row
      ? {
          libraryIdentity: row.library_identity,
          collectionKey: row.collection_key,
          resultRevision: row.result_revision,
          summaryRevision: row.summary_revision,
        }
      : null;
  }

  saveWriteCommit(record: {
    idempotencyKey: string;
    libraryIdentity: string;
    collectionKey: string;
    resultRevision: string;
    summaryRevision: string;
  }): void {
    this.db
      .prepare(`INSERT INTO summary_write_commits(idempotency_key, library_identity, collection_key, result_revision, summary_revision, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`)
      .run(
        record.idempotencyKey,
        record.libraryIdentity,
        record.collectionKey,
        record.resultRevision,
        record.summaryRevision,
        new Date().toISOString(),
      );
  }

  syncState(identity: string): {
    libraryVersion: number;
    lastSyncAt: string;
    verificationState: string;
    lastError: string | null;
  } | null {
    const row = this.db
      .prepare(
        "SELECT library_version, last_sync_at, verification_state, last_error FROM sync_state WHERE library_identity=?",
      )
      .get(identity) as
      | {
          library_version: number;
          last_sync_at: string;
          verification_state: string;
          last_error: string | null;
        }
      | undefined;
    return row
      ? {
          libraryVersion: row.library_version,
          lastSyncAt: row.last_sync_at,
          verificationState: row.verification_state,
          lastError: row.last_error,
        }
      : null;
  }

  setSyncState(
    identity: string,
    libraryVersion: number,
    verificationState: string,
    error: string | null = null,
  ): void {
    this.db
      .prepare(`
      INSERT INTO sync_state(library_identity, library_version, last_sync_at, verification_state, last_error)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(library_identity) DO UPDATE SET library_version=excluded.library_version,
        last_sync_at=excluded.last_sync_at, verification_state=excluded.verification_state, last_error=excluded.last_error
    `)
      .run(identity, libraryVersion, new Date().toISOString(), verificationState, error);
  }

  saveRun(run: RunRecord): void {
    this.db
      .prepare(`INSERT INTO runs(run_id, library_identity, created_at, state, document) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET state=excluded.state, document=excluded.document`)
      .run(run.runID, run.libraryIdentity, run.createdAt, run.state, JSON.stringify(run));
  }

  run(runID: string): RunRecord | null {
    const row = this.db.prepare("SELECT document FROM runs WHERE run_id=?").get(runID) as
      | { document: string }
      | undefined;
    return row ? (JSON.parse(row.document) as RunRecord) : null;
  }

  runs(): RunRecord[] {
    return this.db
      .prepare("SELECT document FROM runs ORDER BY created_at DESC")
      .all()
      .map((row) => JSON.parse((row as { document: string }).document) as RunRecord);
  }

  saveJob(job: JobRecord): void {
    this.db
      .prepare(`INSERT INTO jobs(job_id, run_id, collection_key, state, updated_at, document) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(job_id) DO UPDATE SET state=excluded.state, updated_at=excluded.updated_at, document=excluded.document`)
      .run(job.jobID, job.runID, job.collectionKey, job.state, job.updatedAt, JSON.stringify(job));
  }

  job(jobID: string): JobRecord | null {
    const row = this.db.prepare("SELECT document FROM jobs WHERE job_id=?").get(jobID) as
      | { document: string }
      | undefined;
    return row ? (JSON.parse(row.document) as JobRecord) : null;
  }

  jobs(runID: string): JobRecord[] {
    return this.db
      .prepare("SELECT document FROM jobs WHERE run_id=? ORDER BY updated_at, job_id")
      .all(runID)
      .map((row) => JSON.parse((row as { document: string }).document) as JobRecord);
  }

  audit(type: string, details: Record<string, unknown>): void {
    this.db
      .prepare("INSERT INTO audit_events(at, type, details) VALUES (?, ?, ?)")
      .run(new Date().toISOString(), type, JSON.stringify(details));
  }

  async rebuildFromVault(
    vault: PortableVault,
  ): Promise<{ libraries: number; collections: number; items: number; summaries: number }> {
    const libraries = await vault.listLibraries();
    const totals = { libraries: libraries.length, collections: 0, items: 0, summaries: 0 };
    const transaction = this.db.transaction(
      (payload: {
        libraries: LibraryDocument[];
        collections: CollectionDocument[];
        items: ItemDocument[];
        summaries: SummaryDocument[];
        manuals: ManualDocument[];
      }) => {
        this.db.exec(
          "DELETE FROM collection_items; DELETE FROM collections; DELETE FROM items; DELETE FROM summary_versions; DELETE FROM manual_versions; DELETE FROM libraries;",
        );
        for (const library of payload.libraries) this.upsertLibrary(library);
        for (const collection of payload.collections) this.upsertCollection(collection);
        for (const item of payload.items) this.upsertItem(item);
        for (const summary of payload.summaries) this.upsertSummary(summary);
        for (const manual of payload.manuals) this.upsertManual(manual);
      },
    );
    const payload = {
      libraries,
      collections: [] as CollectionDocument[],
      items: [] as ItemDocument[],
      summaries: [] as SummaryDocument[],
      manuals: [] as ManualDocument[],
    };
    for (const library of libraries) {
      const [collections, items, summaries, manuals] = await Promise.all([
        vault.collections(library.identity),
        vault.items(library.identity),
        vault.summaries(library.identity),
        vault.manuals(library.identity),
      ]);
      payload.collections.push(...collections.map(compactCollection));
      payload.items.push(
        ...items.filter((item) => isSummaryItemType(item.itemType)).map(compactItem),
      );
      payload.summaries.push(...summaries);
      payload.manuals.push(...manuals);
      totals.collections += collections.length;
      totals.items += items.filter((item) => isSummaryItemType(item.itemType)).length;
      totals.summaries += summaries.length;
    }
    transaction(payload);
    return totals;
  }
}
