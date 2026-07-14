import { revision } from "./hash.js";
import type { CollectionDocument, Creator, ItemDocument } from "./types.js";

const EXCLUDED_ITEM_TYPES = new Set(["note", "attachment", "annotation"]);

export function isSummaryItemType(itemType: string): boolean {
  return !EXCLUDED_ITEM_TYPES.has(itemType);
}

function compactCreator(creator: Creator): Creator {
  return {
    ...(creator.creatorType ? { creatorType: String(creator.creatorType) } : {}),
    ...(creator.name ? { name: String(creator.name) } : {}),
    ...(creator.firstName ? { firstName: String(creator.firstName) } : {}),
    ...(creator.lastName ? { lastName: String(creator.lastName) } : {}),
  };
}

export function itemSemanticRevision(
  item: Pick<
    ItemDocument,
    "key" | "itemType" | "title" | "abstract" | "creators" | "date" | "year"
  >,
): string {
  return revision({
    revisionVersion: "2.0",
    key: item.key,
    itemType: item.itemType,
    title: item.title,
    abstract: item.abstract,
    creators: item.creators.map(compactCreator),
    date: item.date,
    year: item.year,
  });
}

export function legacyItemContentRevision(
  item: Pick<
    ItemDocument,
    "key" | "itemType" | "title" | "abstract" | "creators" | "date" | "year" | "version"
  >,
): string {
  return revision({
    key: item.key,
    itemType: item.itemType,
    title: item.title,
    abstract: item.abstract,
    creators: item.creators.map(compactCreator),
    date: item.date,
    year: item.year,
    zoteroVersion: item.version,
  });
}

export function compactCollection(document: CollectionDocument): CollectionDocument {
  return {
    schemaVersion: "1.0",
    libraryIdentity: document.libraryIdentity,
    key: document.key,
    version: document.version,
    name: document.name,
    parentCollection: document.parentCollection,
    deleted: document.deleted,
    syncedAt: document.syncedAt,
  };
}

export function compactItem(document: ItemDocument): ItemDocument {
  const compact: ItemDocument = {
    schemaVersion: "1.0",
    libraryIdentity: document.libraryIdentity,
    key: document.key,
    version: document.version,
    itemType: document.itemType,
    title: document.title,
    abstract: document.abstract,
    creators: document.creators.map(compactCreator),
    date: document.date,
    year: document.year,
    collections: document.collections.slice().sort(),
    deleted: document.deleted,
    contentRevision: "",
    syncedAt: document.syncedAt,
  };
  compact.contentRevision = itemSemanticRevision(compact);
  return compact;
}
