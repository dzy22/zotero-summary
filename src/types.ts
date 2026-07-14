export type VerificationState = "verified" | "offline-unverified" | "not-checked";
export type Freshness = "current" | "stale" | "blocked" | "orphaned" | "offline-unverified";

export interface VaultManifest {
  schemaVersion: "1.0";
  formatVersion: 1;
  createdAt: string;
  updatedAt: string;
}

export interface LibraryDocument {
  schemaVersion: "1.0";
  identity: string;
  type: "user" | "group";
  id: number;
  name: string;
  version: number;
  syncedAt: string;
  verificationState: VerificationState;
}

export interface Creator {
  creatorType?: string;
  name?: string;
  firstName?: string;
  lastName?: string;
}

export interface CollectionDocument {
  schemaVersion: "1.0";
  libraryIdentity: string;
  key: string;
  version: number;
  name: string;
  parentCollection: string | null;
  deleted: boolean;
  syncedAt: string;
}

export interface ItemDocument {
  schemaVersion: "1.0";
  libraryIdentity: string;
  key: string;
  version: number;
  itemType: string;
  title: string;
  abstract: string | null;
  creators: Creator[];
  date: string;
  year: string;
  collections: string[];
  deleted: boolean;
  contentRevision: string;
  syncedAt: string;
}

export interface ChildCollectionSummary {
  collectionKey: string;
  name: string;
  summary: string;
}

export interface StructuredSummary {
  oneParagraphSummary: string;
  mainThemes: string[];
  childCollectionSummaries: ChildCollectionSummary[];
  openQuestions: string[];
}

export interface SummaryDocument {
  schemaVersion: "1.0";
  libraryIdentity: string;
  collectionKey: string;
  inputRevision: string;
  subtreeRevision: string;
  directItemsRevision: string;
  childrenRevision: string;
  summaryRevision: string;
  summary: StructuredSummary;
  generation: { model: string; generatedAt: string };
  source: {
    type: "generated" | "external-agent" | "legacy-zotero-note";
    noteKey?: string;
    noteVersion?: number;
    marker?: string;
    metadata?: Record<string, string>;
    references?: Array<{ type: string; key: string; version?: number }>;
  };
  createdAt: string;
}

export interface ManualDocument {
  schemaVersion: "1.0";
  libraryIdentity: string;
  collectionKey: string;
  manualRevision: string;
  format: "html" | "markdown" | "text";
  content: string;
  source: { type: "external-agent" | "legacy-zotero-note" | "user"; noteKey?: string };
  createdAt: string;
}

export interface SnapshotNode {
  libraryIdentity: string;
  collectionKey: string;
  name: string;
  parentCollectionKey: string | null;
  childCollectionKeys: string[];
  directItems: ItemDocument[];
  path: string[];
  summaryLevel: "leaf" | "intermediate" | "root";
  structureRevision: string;
  directItemsRevision: string;
  childrenRevision: string;
  subtreeRevision: string;
  inputRevision: string;
  freshness: Freshness;
  reasons: string[];
  selectedSummary: SummaryDocument | null;
  summarySelection: "exact" | "compatible" | "legacy-compatible" | "missing";
}

export interface Snapshot {
  schemaVersion: "1.0";
  library: LibraryDocument;
  builtAt: string;
  snapshotRevision: string;
  roots: string[];
  nodes: Record<string, SnapshotNode>;
  counts: Record<string, number>;
}

export interface ZoteroEnvelope<T extends Record<string, unknown>> {
  key: string;
  version: number;
  library?: { type?: string; id?: number; name?: string };
  data: T;
}

export type JobState = "blocked" | "ready" | "leased" | "committed" | "failed" | "superseded";
export interface JobRecord {
  jobID: string;
  runID: string;
  libraryIdentity: string;
  collectionKey: string;
  inputRevision: string;
  state: JobState;
  reasons: string[];
  attempt: number;
  leaseToken: string | null;
  leaseExpiresAt: string | null;
  workerID: string | null;
  validatedResultRevision: string | null;
  idempotencyKey: string | null;
  summaryRevision: string | null;
  createdAt: string;
  updatedAt: string;
  lastError: Record<string, unknown> | null;
}

export interface RunRecord {
  runID: string;
  libraryIdentity: string;
  mode: "incremental" | "full";
  rootCollectionKey: string | null;
  state: "active" | "blocked" | "complete";
  scheduledCollectionKeys: string[];
  latestJobByCollection: Record<string, string>;
  counters: Record<string, number>;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}
