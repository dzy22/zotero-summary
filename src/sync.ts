import { AppError } from "./errors.js";
import type { IndexDatabase } from "./database.js";
import type { PortableVault } from "./vault.js";
import type {
  CollectionDocument,
  Creator,
  ItemDocument,
  LibraryDocument,
  ZoteroEnvelope,
} from "./types.js";
import type { ZoteroLocalClient } from "./zotero-client.js";
import { compactItem, isSummaryItemType } from "./mirror.js";

function text(value: unknown): string {
  const safeValue =
    typeof value === "string" || typeof value === "number" || typeof value === "boolean"
      ? value
      : "";
  return String(safeValue).replace(/\s+/g, " ").trim();
}

function year(date: string): string {
  return date.match(/\b(1[5-9]\d{2}|20\d{2}|21\d{2})\b/)?.[1] ?? "";
}

export class SyncEngine {
  constructor(
    private readonly client: ZoteroLocalClient,
    private readonly vault: PortableVault,
    private readonly index: IndexDatabase,
  ) {}

  private identityFrom(
    envelopes: Array<ZoteroEnvelope<Record<string, unknown>>>,
  ): { identity: string; type: "user" | "group"; id: number; name: string } | null {
    for (const envelope of envelopes) {
      const type =
        envelope.library?.type === "group"
          ? "group"
          : envelope.library?.type === "user"
            ? "user"
            : null;
      const id = Number(envelope.library?.id);
      if (type && Number.isFinite(id) && id > 0)
        return {
          identity: `zotero:${type}:${id}`,
          type,
          id,
          name: text(envelope.library?.name) || `Zotero ${type} ${id}`,
        };
    }
    return null;
  }

  collectionDocument(
    identity: string,
    envelope: ZoteroEnvelope<Record<string, unknown>>,
    syncedAt: string,
  ): CollectionDocument {
    const data = envelope.data;
    return {
      schemaVersion: "1.0",
      libraryIdentity: identity,
      key: envelope.key || text(data.key),
      version: envelope.version || Number(data.version ?? 0),
      name: text(data.name),
      parentCollection: data.parentCollection ? text(data.parentCollection) : null,
      deleted: false,
      syncedAt,
    };
  }

  itemDocument(
    identity: string,
    envelope: ZoteroEnvelope<Record<string, unknown>>,
    syncedAt: string,
  ): ItemDocument {
    const data = envelope.data;
    const creators = Array.isArray(data.creators) ? (data.creators as Creator[]) : [];
    const date = text(data.date);
    const collections = Array.isArray(data.collections) ? data.collections.map(String).sort() : [];
    const base = {
      key: envelope.key || text(data.key),
      itemType: text(data.itemType),
      title: text(data.title),
      abstract: text(data.abstractNote) || null,
      creators,
      date,
      year: year(date),
      zoteroVersion: envelope.version || Number(data.version ?? 0),
    };
    const document: ItemDocument = {
      schemaVersion: "1.0",
      libraryIdentity: identity,
      key: base.key,
      version: base.zoteroVersion,
      itemType: base.itemType,
      title: base.title,
      abstract: base.abstract,
      creators,
      date,
      year: base.year,
      collections,
      deleted: Boolean(data.deleted),
      contentRevision: "",
      syncedAt,
    };
    return compactItem(document);
  }

  async plan(options: { full?: boolean; libraryIdentity?: string } = {}) {
    const libraries = this.index.libraries();
    const selected = options.libraryIdentity
      ? libraries.find((entry) => entry.identity === options.libraryIdentity)
      : libraries[0];
    const state = selected ? this.index.syncState(selected.identity) : null;
    return {
      schemaVersion: "1.0",
      ok: true,
      operation: "sync-plan",
      mode: options.full || !state ? "full" : "incremental",
      libraryIdentity: selected?.identity ?? null,
      since: options.full ? 0 : (state?.libraryVersion ?? 0),
      zoteroWrites: false,
    };
  }

  async run(options: { full?: boolean; libraryIdentity?: string; maxRestarts?: number } = {}) {
    const capability = await this.client.probe();
    const maxRestarts = options.maxRestarts ?? 3;
    for (let attempt = 1; attempt <= maxRestarts; attempt++) {
      const knownLibraries = this.index.libraries();
      const selected = options.libraryIdentity
        ? knownLibraries.find((entry) => entry.identity === options.libraryIdentity)
        : knownLibraries[0];
      const state = selected ? this.index.syncState(selected.identity) : null;
      const since = options.full || !state ? undefined : state.libraryVersion;
      const syncedAt = new Date().toISOString();
      const collectionsResponse = await this.client.all<Record<string, unknown>>(
        "collections",
        since,
      );
      const itemsResponse = await this.client.all<Record<string, unknown>>("items", since);
      const allEnvelopes = [...collectionsResponse.data, ...itemsResponse.data];
      const discovered =
        this.identityFrom(allEnvelopes) ??
        (selected
          ? {
              identity: selected.identity,
              type: selected.type,
              id: selected.id,
              name: selected.name,
            }
          : this.client.configuredIdentity());
      if (!discovered)
        throw new AppError(
          "library-identity-unavailable",
          "Cannot determine a stable Zotero library identity from an empty library. Set ZOTERO_USER_ID to the numeric user ID.",
        );
      if (options.libraryIdentity && options.libraryIdentity !== discovered.identity) {
        throw new AppError(
          "conflict",
          "Connected Zotero library does not match requested library",
          { requested: options.libraryIdentity, discovered: discovered.identity },
        );
      }

      let deleted = {
        data: { collections: [] as string[], items: [] as string[] },
        libraryVersion: collectionsResponse.libraryVersion,
      };
      if (since !== undefined) {
        try {
          deleted = await this.client.deleted(since);
        } catch (error) {
          if (!(error instanceof AppError) || error.code === "zotero-unavailable") throw error;
          options = { ...options, full: true };
          continue;
        }
      }
      const versions = [
        collectionsResponse.libraryVersion,
        itemsResponse.libraryVersion,
        deleted.libraryVersion,
      ].filter((value) => value > 0);
      if (versions.length && !versions.every((value) => value === versions[0])) {
        if (attempt === maxRestarts)
          throw new AppError(
            "conflict",
            "Zotero changed during synchronization",
            { versions, attempts: attempt },
            true,
          );
        await new Promise((resolve) => setTimeout(resolve, attempt * 100));
        continue;
      }
      const libraryVersion = versions[0] ?? selected?.version ?? 0;
      const identity = discovered.identity;
      const collections = collectionsResponse.data.map((entry) =>
        this.collectionDocument(identity, entry, syncedAt),
      );
      const allItems = itemsResponse.data.map((entry) =>
        this.itemDocument(identity, entry, syncedAt),
      );
      const items = allItems.filter((entry) => isSummaryItemType(entry.itemType));

      if (since === undefined) {
        const remoteCollectionKeys = new Set(collections.map((entry) => entry.key));
        for (const local of this.index.collections(identity, true))
          if (!remoteCollectionKeys.has(local.key)) deleted.data.collections.push(local.key);
        const remoteItemKeys = new Set(items.map((entry) => entry.key));
        for (const local of this.index.items(identity, true))
          if (!remoteItemKeys.has(local.key)) deleted.data.items.push(local.key);
      }
      for (const key of new Set(deleted.data.collections)) {
        const current = this.index.collection(identity, key);
        if (current) collections.push({ ...current, deleted: true, syncedAt });
      }
      for (const key of new Set(deleted.data.items)) {
        const current = this.index.item(identity, key);
        if (current) items.push({ ...current, deleted: true, collections: [], syncedAt });
      }

      for (const document of collections) await this.vault.writeCollection(document);
      for (const document of items) await this.vault.writeItem(document);
      const library: LibraryDocument = {
        schemaVersion: "1.0",
        identity,
        type: discovered.type,
        id: discovered.id,
        name: discovered.name,
        version: libraryVersion,
        syncedAt,
        verificationState: "verified",
      };
      await this.vault.writeLibrary(library);
      this.index.upsertLibrary(library);
      for (const document of collections) this.index.upsertCollection(document);
      for (const document of items) this.index.upsertItem(document);
      for (const item of this.index.items(identity, true)) {
        if (!isSummaryItemType(item.itemType)) {
          this.index.removeItem(identity, item.key);
          await this.vault.removeItem(identity, item.key);
        }
      }
      const compacted = await this.vault.compactMirror(identity);
      this.index.setSyncState(identity, libraryVersion, "verified");
      this.index.audit("sync-complete", {
        identity,
        mode: since === undefined ? "full" : "incremental",
        since: since ?? 0,
        libraryVersion,
        collections: collections.length,
        items: items.length,
        compacted,
        capability,
      });
      return {
        schemaVersion: "1.0",
        ok: true,
        operation: "sync",
        mode: since === undefined ? "full" : "incremental",
        libraryIdentity: identity,
        libraryVersion,
        collections: collections.length,
        items: items.length,
        deletedCollections: deleted.data.collections.length,
        deletedItems: deleted.data.items.length,
        mirrorCompaction: compacted,
        capability,
        zoteroWrites: false,
      };
    }
    throw new AppError("internal-error", "Synchronization restart loop ended unexpectedly");
  }
}
