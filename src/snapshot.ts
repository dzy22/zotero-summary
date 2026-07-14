import { revision } from "./hash.js";
import { AppError } from "./errors.js";
import type { IndexDatabase } from "./database.js";
import type { Snapshot, SnapshotNode, SummaryDocument } from "./types.js";
import { isSummaryItemType, legacyItemContentRevision } from "./mirror.js";

export const SUMMARY_SCHEMA_VERSION = "1.0";
export const SUMMARY_POLICY_VERSION = "2.0";

function compareSummary(a: SummaryDocument, b: SummaryDocument): number {
  return (
    b.generation.generatedAt.localeCompare(a.generation.generatedAt) ||
    b.summaryRevision.localeCompare(a.summaryRevision)
  );
}

export class SnapshotBuilder {
  constructor(private readonly index: IndexDatabase) {}

  build(libraryIdentity: string): Snapshot {
    const library = this.index.library(libraryIdentity);
    if (!library) throw new AppError("not-found", "Library not found", { libraryIdentity });
    const collections = this.index.collections(libraryIdentity);
    const items = this.index.items(libraryIdentity).filter((item) => !item.deleted);
    const summaries = this.index.summaries(libraryIdentity);
    const summaryByCollection = new Map<string, SummaryDocument[]>();
    for (const summary of summaries) {
      const list = summaryByCollection.get(summary.collectionKey) ?? [];
      list.push(summary);
      summaryByCollection.set(summary.collectionKey, list);
    }
    for (const list of summaryByCollection.values()) list.sort(compareSummary);

    const nodes: Record<string, SnapshotNode> = {};
    const legacyDirectItemsRevisions = new Map<string, string>();
    for (const collection of collections) {
      const directItems = items
        .filter(
          (item) => item.collections.includes(collection.key) && isSummaryItemType(item.itemType),
        )
        .sort((a, b) => a.key.localeCompare(b.key));
      nodes[collection.key] = {
        libraryIdentity,
        collectionKey: collection.key,
        name: collection.name,
        parentCollectionKey: collection.parentCollection,
        childCollectionKeys: [],
        directItems,
        path: [],
        summaryLevel: "leaf",
        structureRevision: "",
        directItemsRevision: revision(
          directItems.map((item) => ({ key: item.key, contentRevision: item.contentRevision })),
        ),
        childrenRevision: "",
        subtreeRevision: "",
        inputRevision: "",
        freshness: library.verificationState === "verified" ? "stale" : "offline-unverified",
        reasons: [],
        selectedSummary: null,
        summarySelection: "missing",
      };
      legacyDirectItemsRevisions.set(
        collection.key,
        revision(
          directItems.map((item) => ({
            key: item.key,
            contentRevision: legacyItemContentRevision(item),
          })),
        ),
      );
    }
    for (const node of Object.values(nodes)) {
      if (node.parentCollectionKey && nodes[node.parentCollectionKey])
        nodes[node.parentCollectionKey]!.childCollectionKeys.push(node.collectionKey);
      node.childCollectionKeys.sort();
    }

    const pathFor = (node: SnapshotNode): string[] => {
      const names = [node.name];
      let parent = node.parentCollectionKey;
      const seen = new Set([node.collectionKey]);
      while (parent && nodes[parent] && !seen.has(parent)) {
        seen.add(parent);
        names.unshift(nodes[parent]!.name);
        parent = nodes[parent]!.parentCollectionKey;
      }
      return names;
    };
    for (const node of Object.values(nodes)) {
      node.path = pathFor(node);
      node.summaryLevel = node.childCollectionKeys.length
        ? node.parentCollectionKey
          ? "intermediate"
          : "root"
        : "leaf";
      node.structureRevision = revision({
        collectionKey: node.collectionKey,
        name: node.name,
        parentCollectionKey: node.parentCollectionKey,
        childCollectionKeys: node.childCollectionKeys,
        directItemKeys: node.directItems.map((item) => item.key),
      });
    }

    const visiting = new Set<string>();
    const visited = new Set<string>();
    const compute = (key: string): SnapshotNode => {
      if (visited.has(key)) return nodes[key]!;
      if (visiting.has(key)) throw new AppError("conflict", "Collection cycle detected", { key });
      const node = nodes[key];
      if (!node)
        throw new AppError("not-found", "Collection referenced by tree is missing", { key });
      visiting.add(key);
      const children = node.childCollectionKeys.map(compute);
      visiting.delete(key);
      node.childrenRevision = revision(
        children.map((child) => ({
          collectionKey: child.collectionKey,
          summaryRevision: child.selectedSummary?.summaryRevision ?? null,
        })),
      );
      node.subtreeRevision = revision({
        revisionVersion: "2.0",
        directItems: node.directItems.map((item) => ({
          key: item.key,
          contentRevision: item.contentRevision,
        })),
        children: children.map((child) => ({
          collectionKey: child.collectionKey,
          subtreeRevision: child.subtreeRevision,
        })),
      });
      node.inputRevision = revision({
        schemaVersion: SUMMARY_SCHEMA_VERSION,
        policyVersion: SUMMARY_POLICY_VERSION,
        subtreeRevision: node.subtreeRevision,
        childSummaries: children.map((child) => ({
          collectionKey: child.collectionKey,
          summaryRevision: child.selectedSummary?.summaryRevision ?? null,
        })),
      });
      const candidates = summaryByCollection.get(key) ?? [];
      const exact = candidates.find((summary) => summary.inputRevision === node.inputRevision);
      const compatible = candidates.find(
        (summary) =>
          summary.directItemsRevision === node.directItemsRevision &&
          summary.childrenRevision === node.childrenRevision,
      );
      const legacyCompatible = candidates.find(
        (summary) =>
          summary.directItemsRevision === legacyDirectItemsRevisions.get(key) &&
          summary.childrenRevision === node.childrenRevision,
      );
      node.selectedSummary = exact ?? compatible ?? legacyCompatible ?? null;
      node.summarySelection = exact
        ? "exact"
        : compatible
          ? "compatible"
          : legacyCompatible
            ? "legacy-compatible"
            : "missing";
      if (library.verificationState !== "verified") {
        node.freshness = "offline-unverified";
        node.reasons = ["zotero-not-verified"];
      } else {
        const blocked = children.filter((child) => child.freshness !== "current");
        if (blocked.length) {
          node.freshness = "blocked";
          node.reasons = blocked.map((child) => `child-not-current:${child.collectionKey}`);
        } else if (!node.selectedSummary) {
          node.freshness = "stale";
          node.reasons = [candidates.length ? "input-revision-changed" : "summary-missing"];
        } else {
          node.freshness = "current";
          node.reasons =
            node.summarySelection === "compatible"
              ? ["semantic-revision-compatible"]
              : node.summarySelection === "legacy-compatible"
                ? ["legacy-semantic-revision-compatible"]
                : [];
        }
      }
      visited.add(key);
      return node;
    };
    Object.keys(nodes).forEach(compute);
    const roots = Object.values(nodes)
      .filter((node) => !node.parentCollectionKey || !nodes[node.parentCollectionKey])
      .map((node) => node.collectionKey)
      .sort();
    const counts: Record<string, number> = {
      collections: Object.keys(nodes).length,
      items: items.filter((item) => isSummaryItemType(item.itemType)).length,
    };
    for (const node of Object.values(nodes))
      counts[node.freshness] = (counts[node.freshness] ?? 0) + 1;
    return {
      schemaVersion: "1.0",
      library,
      builtAt: new Date().toISOString(),
      snapshotRevision: revision(
        Object.keys(nodes)
          .sort()
          .map((key) => ({
            key,
            inputRevision: nodes[key]!.inputRevision,
            freshness: nodes[key]!.freshness,
          })),
      ),
      roots,
      nodes,
      counts,
    };
  }

  tree(snapshot: Snapshot, root?: string, includeItems = true): unknown[] {
    const sort = (keys: string[]) =>
      keys.slice().sort(
        (a, b) =>
          snapshot.nodes[a]!.name.localeCompare(snapshot.nodes[b]!.name, "en", {
            sensitivity: "base",
            numeric: true,
          }) || a.localeCompare(b),
      );
    const build = (key: string): unknown => {
      const node = snapshot.nodes[key]!;
      return {
        collectionKey: node.collectionKey,
        name: node.name,
        path: node.path,
        summaryLevel: node.summaryLevel,
        freshness: node.freshness,
        reasons: node.reasons,
        revisions: {
          structure: node.structureRevision,
          subtree: node.subtreeRevision,
          input: node.inputRevision,
        },
        summary: node.selectedSummary
          ? this.presentSummary(snapshot, node.selectedSummary).summary
          : null,
        summaryRevision: node.selectedSummary?.summaryRevision ?? null,
        summarySelection: node.summarySelection,
        directItems: includeItems ? node.directItems : undefined,
        children: sort(node.childCollectionKeys).map(build),
      };
    };
    const roots = root ? [root] : snapshot.roots;
    if (root && !snapshot.nodes[root])
      throw new AppError("not-found", "Collection not found", { collectionKey: root });
    return sort(roots).map(build);
  }

  presentSummary(snapshot: Snapshot, document: SummaryDocument): SummaryDocument {
    return {
      ...document,
      summary: {
        ...document.summary,
        childCollectionSummaries: document.summary.childCollectionSummaries.map((child) => ({
          ...child,
          name: snapshot.nodes[child.collectionKey]?.name ?? child.name,
        })),
      },
    };
  }
}
