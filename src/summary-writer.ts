import { randomUUID } from "node:crypto";
import { AppError } from "./errors.js";
import { revision } from "./hash.js";
import { validateSummaryWrite } from "./model-contract.js";
import type { IndexDatabase } from "./database.js";
import type { PortableVault } from "./vault.js";
import type { SnapshotBuilder } from "./snapshot.js";
import type { SummaryDocument } from "./types.js";

export class SummaryWriter {
  constructor(
    private readonly index: IndexDatabase,
    private readonly vault: PortableVault,
    private readonly snapshots: SnapshotBuilder,
  ) {}

  async write(request: {
    libraryIdentity: string;
    collectionKey: string;
    result: unknown;
    dryRun?: boolean;
    validationToken?: string;
    idempotencyKey?: string;
  }) {
    const snapshot = this.snapshots.build(request.libraryIdentity);
    if (snapshot.library.verificationState !== "verified") {
      throw new AppError(
        "conflict",
        "Summary writes require a successfully synchronized Zotero library",
        { verificationState: snapshot.library.verificationState },
      );
    }
    const node = snapshot.nodes[request.collectionKey];
    if (!node)
      throw new AppError("not-found", "Collection not found", {
        collectionKey: request.collectionKey,
      });
    if (node.freshness === "blocked") {
      throw new AppError(
        "conflict",
        "Blocked collections cannot be written until every child Summary is current",
        { collectionKey: request.collectionKey, reasons: node.reasons },
      );
    }
    const childNames = new Map(
      node.childCollectionKeys.map((key) => [key, snapshot.nodes[key]!.name]),
    );
    const validated = validateSummaryWrite(request.result, node, childNames);
    const resultRevision = revision(validated);
    const summaryRevision = revision(validated.summary);

    if (request.dryRun !== false) {
      const token = `validate_${randomUUID().replaceAll("-", "")}`;
      const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
      this.index.saveWriteValidation({
        token,
        libraryIdentity: request.libraryIdentity,
        collectionKey: request.collectionKey,
        inputRevision: node.inputRevision,
        resultRevision,
        expiresAt,
      });
      return {
        schemaVersion: "1.0",
        ok: true,
        operation: "validate-summary-write",
        dryRun: true,
        libraryIdentity: request.libraryIdentity,
        collectionKey: request.collectionKey,
        inputRevision: node.inputRevision,
        resultRevision,
        summaryRevision,
        validationToken: token,
        validationExpiresAt: expiresAt,
      };
    }

    if (!request.idempotencyKey)
      throw new AppError("invalid-arguments", "Summary commit requires --idempotency-key");
    const existingCommit = this.index.writeCommit(request.idempotencyKey);
    if (existingCommit) {
      if (
        existingCommit.libraryIdentity !== request.libraryIdentity ||
        existingCommit.collectionKey !== request.collectionKey ||
        existingCommit.resultRevision !== resultRevision
      ) {
        throw new AppError("conflict", "Idempotency key was already used for different content", {
          idempotencyKey: request.idempotencyKey,
          existingCommit,
        });
      }
      const current = this.snapshots.build(request.libraryIdentity).nodes[request.collectionKey];
      return {
        schemaVersion: "1.0",
        ok: true,
        operation: "write-summary",
        dryRun: false,
        idempotentReplay: true,
        ...existingCommit,
        freshness: current?.freshness ?? "orphaned",
      };
    }
    if (!request.validationToken)
      throw new AppError(
        "invalid-arguments",
        "Summary commit requires a validation token from an identical dry-run",
      );
    const validation = this.index.writeValidation(request.validationToken);
    if (!validation || validation.used || Date.parse(validation.expiresAt) <= Date.now()) {
      throw new AppError("conflict", "Summary validation token is missing, used, or expired", {
        validationToken: request.validationToken,
      });
    }
    if (
      validation.libraryIdentity !== request.libraryIdentity ||
      validation.collectionKey !== request.collectionKey ||
      validation.inputRevision !== node.inputRevision ||
      validation.resultRevision !== resultRevision
    ) {
      throw new AppError("stale-job", "Summary content or Zotero input changed after dry-run", {
        validation,
        currentInputRevision: node.inputRevision,
        resultRevision,
      });
    }
    const document: SummaryDocument = {
      schemaVersion: "1.0",
      libraryIdentity: request.libraryIdentity,
      collectionKey: request.collectionKey,
      inputRevision: node.inputRevision,
      subtreeRevision: node.subtreeRevision,
      directItemsRevision: node.directItemsRevision,
      childrenRevision: node.childrenRevision,
      summaryRevision,
      summary: validated.summary,
      generation: validated.generation,
      source: validated.source,
      createdAt: new Date().toISOString(),
    };
    await this.vault.writeSummary(document);
    this.index.upsertSummary(document);
    this.index.saveWriteCommit({
      idempotencyKey: request.idempotencyKey,
      libraryIdentity: request.libraryIdentity,
      collectionKey: request.collectionKey,
      resultRevision,
      summaryRevision,
    });
    this.index.consumeWriteValidation(request.validationToken);
    this.index.audit("summary-written", {
      libraryIdentity: request.libraryIdentity,
      collectionKey: request.collectionKey,
      inputRevision: node.inputRevision,
      summaryRevision,
      idempotencyKey: request.idempotencyKey,
      source: validated.source,
    });
    const current = this.snapshots.build(request.libraryIdentity).nodes[request.collectionKey];
    return {
      schemaVersion: "1.0",
      ok: true,
      operation: "write-summary",
      dryRun: false,
      idempotentReplay: false,
      libraryIdentity: request.libraryIdentity,
      collectionKey: request.collectionKey,
      inputRevision: node.inputRevision,
      resultRevision,
      summaryRevision,
      freshness: current?.freshness ?? "orphaned",
      source: validated.source,
    };
  }
}
