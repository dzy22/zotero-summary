import path from "node:path";
import os from "node:os";
import { readFile } from "node:fs/promises";
import { AppError } from "./errors.js";
import { resolveConfig, type AppConfig } from "./config.js";
import { PortableVault } from "./vault.js";
import { IndexDatabase } from "./database.js";
import { ZoteroLocalClient } from "./zotero-client.js";
import { SyncEngine } from "./sync.js";
import { SnapshotBuilder } from "./snapshot.js";
import { Orchestrator } from "./orchestrator.js";
import { SummaryWriter } from "./summary-writer.js";
import type { SummaryDocument } from "./types.js";

function manualText(html: string): string {
  return html
    .replace(/<br\s*\/?\s*>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
}

export class Application {
  readonly config: AppConfig;
  readonly vault: PortableVault;
  readonly index: IndexDatabase;
  readonly client: ZoteroLocalClient;
  readonly sync: SyncEngine;
  readonly snapshots: SnapshotBuilder;
  readonly orchestrator: Orchestrator;
  readonly summaryWriter: SummaryWriter;

  private constructor(config: AppConfig) {
    this.config = config;
    this.vault = new PortableVault(config.dataDir);
    this.index = new IndexDatabase(path.join(config.localDir, "index.sqlite3"));
    this.client = new ZoteroLocalClient(config.zoteroBaseURL, config.zoteroUserID);
    this.sync = new SyncEngine(this.client, this.vault, this.index);
    this.snapshots = new SnapshotBuilder(this.index);
    this.orchestrator = new Orchestrator(this.index, this.vault, this.snapshots);
    this.summaryWriter = new SummaryWriter(this.index, this.vault, this.snapshots);
  }

  static async create(overrides: Partial<AppConfig> = {}): Promise<Application> {
    const app = new Application(resolveConfig(overrides));
    await app.vault.init();
    await app.index.rebuildFromVault(app.vault);
    for (const library of app.index.libraries()) {
      const localSync = app.index.syncState(library.identity);
      app.index.upsertLibrary({
        ...library,
        verificationState:
          localSync?.verificationState === "verified" ? "verified" : "offline-unverified",
      });
    }
    return app;
  }

  close(): void {
    this.index.close();
  }

  status() {
    const libraries = this.index.libraries().map((library) => {
      const activeCollections = new Set(
        this.index.collections(library.identity).map((entry) => entry.key),
      );
      const orphanedSummaries = this.index
        .summaries(library.identity)
        .filter((summary) => !activeCollections.has(summary.collectionKey)).length;
      return { ...library, syncState: this.index.syncState(library.identity), orphanedSummaries };
    });
    return {
      schemaVersion: "1.0",
      ok: true,
      appVersion: "0.1.0",
      zoteroAccess: "read-only-local-api",
      zoteroWrites: false,
      dataDir: this.config.dataDir,
      localDir: this.config.localDir,
      libraries,
    };
  }

  resolveLibrary(identity?: string): string {
    const libraries = this.index.libraries();
    if (identity) {
      if (!libraries.some((library) => library.identity === identity))
        throw new AppError("not-found", "Library not found", { libraryIdentity: identity });
      return identity;
    }
    if (libraries.length === 1) return libraries[0]!.identity;
    if (!libraries.length)
      throw new AppError(
        "not-found",
        "No library has been synchronized. Run `zotero-summary sync run --full` first.",
      );
    throw new AppError(
      "collection-ambiguous",
      "Multiple libraries are available; specify --library",
      { candidates: libraries.map((library) => library.identity) },
    );
  }

  tree(identity?: string, root?: string, includeItems = true) {
    const libraryIdentity = this.resolveLibrary(identity);
    const snapshot = this.snapshots.build(libraryIdentity);
    return {
      schemaVersion: "1.0",
      ok: true,
      libraryIdentity,
      snapshotRevision: snapshot.snapshotRevision,
      counts: snapshot.counts,
      tree: this.snapshots.tree(snapshot, root, includeItems),
    };
  }

  collection(key: string, identity?: string) {
    const libraryIdentity = this.resolveLibrary(identity);
    const snapshot = this.snapshots.build(libraryIdentity);
    const node = snapshot.nodes[key];
    if (!node)
      throw new AppError("not-found", "Collection not found", {
        collectionKey: key,
        libraryIdentity,
      });
    return { schemaVersion: "1.0", ok: true, collection: node };
  }

  searchCollections(query: string, identity?: string) {
    const libraryIdentity = this.resolveLibrary(identity);
    const snapshot = this.snapshots.build(libraryIdentity);
    const needle = query.toLowerCase();
    const results = Object.values(snapshot.nodes).filter(
      (node) =>
        node.collectionKey === query ||
        node.name.toLowerCase().includes(needle) ||
        node.path.join(" ").toLowerCase().includes(needle),
    );
    return {
      schemaVersion: "1.0",
      ok: true,
      libraryIdentity,
      query,
      results: results.map((node) => ({
        collectionKey: node.collectionKey,
        name: node.name,
        path: node.path,
        freshness: node.freshness,
      })),
    };
  }

  item(key: string, identity?: string) {
    const libraryIdentity = this.resolveLibrary(identity);
    const item = this.index.item(libraryIdentity, key);
    if (!item || item.deleted)
      throw new AppError("not-found", "Item not found", { itemKey: key, libraryIdentity });
    return { schemaVersion: "1.0", ok: true, item };
  }

  itemsForCollection(key: string, identity?: string) {
    const node = this.collection(key, identity).collection;
    return {
      schemaVersion: "1.0",
      ok: true,
      libraryIdentity: node.libraryIdentity,
      collectionKey: key,
      items: node.directItems,
    };
  }

  searchItems(query: string, options: { libraryIdentity?: string; itemType?: string } = {}) {
    const libraryIdentity = this.resolveLibrary(options.libraryIdentity);
    const needle = query.toLowerCase();
    const items = this.index.items(libraryIdentity).filter((item) => {
      if (options.itemType && item.itemType !== options.itemType) return false;
      const searchable = [
        item.key,
        item.title,
        item.abstract ?? "",
        item.creators
          .map(
            (creator) =>
              creator.name ?? [creator.firstName, creator.lastName].filter(Boolean).join(" "),
          )
          .join(" "),
      ]
        .join(" ")
        .toLowerCase();
      return !needle || searchable.includes(needle);
    });
    return {
      schemaVersion: "1.0",
      ok: true,
      libraryIdentity,
      query,
      itemType: options.itemType ?? null,
      items,
    };
  }

  summary(key: string, identity?: string, summaryRevision?: string) {
    const libraryIdentity = this.resolveLibrary(identity);
    const snapshot = this.snapshots.build(libraryIdentity);
    const node = snapshot.nodes[key];
    if (!node) throw new AppError("not-found", "Collection not found", { collectionKey: key });
    const selected = summaryRevision
      ? (this.index
          .summaries(libraryIdentity, key)
          .find((entry) => entry.summaryRevision === summaryRevision) ?? null)
      : node.selectedSummary;
    if (!selected)
      throw new AppError("not-found", "Summary not found", {
        collectionKey: key,
        summaryRevision: summaryRevision ?? null,
      });
    const state = this.index.syncState(libraryIdentity);
    return {
      schemaVersion: "1.0",
      ok: true,
      libraryIdentity,
      collectionKey: key,
      freshness: node.freshness,
      reasons: node.reasons,
      inputRevision: node.inputRevision,
      verificationState:
        node.freshness === "offline-unverified" ? "offline-unverified" : "verified",
      lastZoteroSyncAt: state?.lastSyncAt ?? null,
      summary: this.snapshots.presentSummary(snapshot, selected),
    };
  }

  summaryHistory(key: string, identity?: string) {
    const libraryIdentity = this.resolveLibrary(identity);
    const snapshot = this.snapshots.build(libraryIdentity);
    return {
      schemaVersion: "1.0",
      ok: true,
      libraryIdentity,
      collectionKey: key,
      summaries: this.index
        .summaries(libraryIdentity, key)
        .map((summary) => this.snapshots.presentSummary(snapshot, summary)),
    };
  }

  searchSummaries(query: string, identity?: string) {
    const libraryIdentity = this.resolveLibrary(identity);
    const needle = query.toLowerCase();
    const snapshot = this.snapshots.build(libraryIdentity);
    const results = Object.values(snapshot.nodes)
      .filter((node) => {
        const summary = node.selectedSummary
          ? this.snapshots.presentSummary(snapshot, node.selectedSummary).summary
          : null;
        return (
          node.name.toLowerCase().includes(needle) ||
          (summary ? JSON.stringify(summary).toLowerCase().includes(needle) : false)
        );
      })
      .map((node) => ({
        collectionKey: node.collectionKey,
        name: node.name,
        path: node.path,
        freshness: node.freshness,
        summary: node.selectedSummary
          ? this.snapshots.presentSummary(snapshot, node.selectedSummary).summary
          : null,
      }));
    return { schemaVersion: "1.0", ok: true, libraryIdentity, query, results };
  }

  summaryStatus(identity?: string, rootCollectionKey?: string) {
    const libraryIdentity = this.resolveLibrary(identity);
    const snapshot = this.snapshots.build(libraryIdentity);
    const keys: string[] = [];
    const visit = (key: string) => {
      keys.push(key);
      for (const child of snapshot.nodes[key]!.childCollectionKeys) visit(child);
    };
    if (rootCollectionKey) {
      if (!snapshot.nodes[rootCollectionKey])
        throw new AppError("not-found", "Collection not found", {
          collectionKey: rootCollectionKey,
        });
      visit(rootCollectionKey);
    } else keys.push(...Object.keys(snapshot.nodes));
    const collections = keys
      .map((key) => snapshot.nodes[key]!)
      .sort(
        (a, b) => b.path.length - a.path.length || a.path.join("/").localeCompare(b.path.join("/")),
      );
    const activeKeys = new Set(Object.keys(snapshot.nodes));
    const orphanedByCollection = new Map<string, SummaryDocument[]>();
    for (const summary of this.index.summaries(libraryIdentity)) {
      if (activeKeys.has(summary.collectionKey)) continue;
      const list = orphanedByCollection.get(summary.collectionKey) ?? [];
      list.push(summary);
      orphanedByCollection.set(summary.collectionKey, list);
    }
    const orphaned = [...orphanedByCollection.entries()]
      .map(([collectionKey, summaries]) => ({
        collectionKey,
        freshness: "orphaned" as const,
        summaryCount: summaries.length,
        summaryRevisions: summaries.map((summary) => summary.summaryRevision),
        latestGeneratedAt:
          summaries
            .map((summary) => summary.generation.generatedAt)
            .sort()
            .at(-1) ?? null,
      }))
      .sort((a, b) => a.collectionKey.localeCompare(b.collectionKey));
    const state = this.index.syncState(libraryIdentity);
    return {
      schemaVersion: "1.0",
      ok: true,
      libraryIdentity,
      snapshotRevision: snapshot.snapshotRevision,
      verificationState: snapshot.library.verificationState,
      lastZoteroSyncAt: state?.lastSyncAt ?? null,
      counts: collections.reduce<Record<string, number>>(
        (counts, node) => {
          counts.total = (counts.total ?? 0) + 1;
          counts[node.freshness] = (counts[node.freshness] ?? 0) + 1;
          counts.orphaned = orphaned.length;
          return counts;
        },
        { orphaned: orphaned.length },
      ),
      needsUpdate: collections
        .filter((node) => node.freshness !== "current")
        .map((node) => ({
          collectionKey: node.collectionKey,
          name: node.name,
          path: node.path,
          freshness: node.freshness,
          reasons: node.reasons,
          inputRevision: node.inputRevision,
          readyForUpdate: node.freshness === "stale",
        })),
      orphaned,
    };
  }

  context(
    key: string,
    options: {
      libraryIdentity?: string;
      includeItems?: boolean;
      includeChildren?: boolean;
      maxItems?: number;
    } = {},
  ) {
    const libraryIdentity = this.resolveLibrary(options.libraryIdentity);
    const snapshot = this.snapshots.build(libraryIdentity);
    const node = snapshot.nodes[key];
    if (!node) throw new AppError("not-found", "Collection not found", { collectionKey: key });
    const maxItems = Math.max(0, options.maxItems ?? 50);
    const items = options.includeItems === false ? [] : node.directItems.slice(0, maxItems);
    const state = this.index.syncState(libraryIdentity);
    return {
      schemaVersion: "1.0",
      ok: true,
      libraryIdentity,
      collection: { key, name: node.name, path: node.path, summaryLevel: node.summaryLevel },
      freshness: node.freshness,
      reasons: node.reasons,
      inputRevision: node.inputRevision,
      readyForUpdate: node.freshness === "stale",
      verificationState:
        node.freshness === "offline-unverified" ? "offline-unverified" : "verified",
      lastZoteroSyncAt: state?.lastSyncAt ?? null,
      summary: node.selectedSummary
        ? this.snapshots.presentSummary(snapshot, node.selectedSummary)
        : null,
      directItems: items,
      children:
        options.includeChildren === false
          ? []
          : node.childCollectionKeys.map((childKey) => ({
              collectionKey: childKey,
              name: snapshot.nodes[childKey]!.name,
              freshness: snapshot.nodes[childKey]!.freshness,
              summary: snapshot.nodes[childKey]!.selectedSummary
                ? this.snapshots.presentSummary(
                    snapshot,
                    snapshot.nodes[childKey]!.selectedSummary!,
                  )
                : null,
            })),
      manualNotes: this.index.manuals(libraryIdentity, key).map((manual) => ({
        ...manual,
        content: manualText(manual.content),
        originalFormat: manual.format,
      })),
      truncated: node.directItems.length > items.length,
      totalDirectItems: node.directItems.length,
      warnings: [
        node.freshness !== "current" ? `summary-${node.freshness}` : "",
        node.directItems.length > items.length ? "direct-items-truncated" : "",
      ].filter(Boolean),
    };
  }

  async syncRun(options: { full?: boolean; libraryIdentity?: string } = {}) {
    return this.synchronize(options);
  }

  async submitJob(
    jobID: string,
    request: { leaseToken: string; result: unknown; dryRun?: boolean; idempotencyKey?: string },
  ) {
    const job = this.index.job(jobID);
    if (!job) throw new AppError("not-found", "Job not found", { jobID });
    await this.synchronize({ libraryIdentity: job.libraryIdentity });
    return this.orchestrator.submit(jobID, { ...request, dryRun: request.dryRun === true });
  }

  async submitJobBatch(
    runID: string,
    request: {
      results: Array<{
        jobID: string;
        leaseToken: string;
        result: unknown;
        idempotencyKey?: string;
      }>;
      dryRun?: boolean;
    },
  ) {
    const run = this.index.run(runID);
    if (!run) throw new AppError("not-found", "Run not found", { runID });
    await this.synchronize({ libraryIdentity: run.libraryIdentity });
    return this.orchestrator.submitBatch(runID, {
      results: request.results,
      dryRun: request.dryRun === true,
    });
  }

  async writeSummary(request: {
    libraryIdentity?: string;
    collectionKey: string;
    result: unknown;
    dryRun?: boolean;
    validationToken?: string;
    idempotencyKey?: string;
  }) {
    const libraryIdentity = this.resolveLibrary(request.libraryIdentity);
    await this.synchronize({ libraryIdentity });
    return this.summaryWriter.write({
      libraryIdentity,
      collectionKey: request.collectionKey,
      result: request.result,
      ...(request.dryRun !== undefined ? { dryRun: request.dryRun } : {}),
      ...(request.validationToken ? { validationToken: request.validationToken } : {}),
      ...(request.idempotencyKey ? { idempotencyKey: request.idempotencyKey } : {}),
    });
  }

  private async synchronize(options: { full?: boolean; libraryIdentity?: string } = {}) {
    const result = await this.sync.run(options);
    const snapshot = this.snapshots.build(result.libraryIdentity);
    let promotedSummaries = 0;
    for (const node of Object.values(snapshot.nodes)) {
      if (
        !node.selectedSummary ||
        (node.summarySelection !== "compatible" && node.summarySelection !== "legacy-compatible")
      )
        continue;
      const promoted = {
        ...node.selectedSummary,
        inputRevision: node.inputRevision,
        subtreeRevision: node.subtreeRevision,
        directItemsRevision: node.directItemsRevision,
        childrenRevision: node.childrenRevision,
        source: {
          ...node.selectedSummary.source,
          metadata: { ...node.selectedSummary.source.metadata, semanticRevisionUpgrade: "2.0" },
        },
      };
      await this.vault.writeSummary(promoted);
      this.index.upsertSummary(promoted);
      promotedSummaries++;
    }
    if (promotedSummaries)
      this.index.audit("semantic-revisions-promoted", {
        libraryIdentity: result.libraryIdentity,
        promotedSummaries,
      });
    return { ...result, promotedSummaries };
  }

  skillPath(): string {
    return path.join(this.config.projectRoot, "skills", "use-zotero-summaries");
  }

  async installSkill(target?: string): Promise<string> {
    const root =
      target ?? path.join(process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex"), "skills");
    return this.vault.installSkill(this.skillPath(), root);
  }

  async validateSkill() {
    const skill = await readFile(path.join(this.skillPath(), "SKILL.md"), "utf8");
    const frontmatter = skill.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    const errors: string[] = [];
    if (!frontmatter) errors.push("frontmatter-missing");
    if (!/^name:\s*use-zotero-summaries\s*$/m.test(frontmatter?.[1] ?? ""))
      errors.push("name-invalid");
    if (!/^description:\s*.+$/m.test(frontmatter?.[1] ?? "")) errors.push("description-missing");
    for (const file of [
      "agents/openai.yaml",
      "references/cli-reference.md",
      "references/data-contracts.md",
    ]) {
      try {
        await readFile(path.join(this.skillPath(), file), "utf8");
      } catch {
        errors.push(`missing:${file}`);
      }
    }
    return { schemaVersion: "1.0", ok: errors.length === 0, skillPath: this.skillPath(), errors };
  }
}
