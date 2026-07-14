import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { Application } from "../src/application.js";
import { buildServer } from "../src/server.js";
import { revision } from "../src/hash.js";
import type { LibraryDocument, SummaryDocument } from "../src/types.js";

describe("local web service", () => {
  it("serves the UI and versioned status API without Zotero", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "server-"));
    const app = await Application.create({
      projectRoot: process.cwd(),
      dataDir: path.join(root, "data"),
      localDir: path.join(root, "local"),
    });
    const server = buildServer(app);
    try {
      const status = await server.inject({ method: "GET", url: "/api/v1/status" });
      expect(status.statusCode).toBe(200);
      expect(status.json()).toMatchObject({ ok: true, zoteroWrites: false, libraries: [] });
      const page = await server.inject({ method: "GET", url: "/" });
      expect(page.statusCode).toBe(200);
      expect(page.headers["content-type"]).toContain("text/html");
      expect(page.body).toContain("Zotero Summary");
      expect(page.body).toContain('role="tree"');
      expect(page.body).toContain("data-toggle");
      expect(page.body).toContain("Expand all");
      expect(page.body).toContain("Collapse all");
    } finally {
      await server.close();
      app.close();
    }
  });

  it("exposes orphaned Summary details separately from actionable updates", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "server-orphaned-"));
    const app = await Application.create({
      projectRoot: process.cwd(),
      dataDir: path.join(root, "data"),
      localDir: path.join(root, "local"),
    });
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
      const summary = {
        oneParagraphSummary: "An orphaned collection summary.",
        mainThemes: ["Theme one", "Theme two"],
        childCollectionSummaries: [],
        openQuestions: ["What remains open?"],
      };
      const document: SummaryDocument = {
        schemaVersion: "1.0",
        libraryIdentity: library.identity,
        collectionKey: "DELETED1",
        inputRevision: "sha256:old",
        subtreeRevision: "sha256:old",
        directItemsRevision: "sha256:old",
        childrenRevision: "sha256:old",
        summaryRevision: revision(summary),
        summary,
        generation: { model: "test", generatedAt: "2026-01-01T00:00:00Z" },
        source: { type: "external-agent" },
        createdAt: "2026-01-01T00:00:00Z",
      };
      app.index.upsertLibrary(library);
      app.index.upsertSummary(document);
      expect(app.summaryStatus()).toMatchObject({
        counts: { orphaned: 1 },
        needsUpdate: [],
        orphaned: [{ collectionKey: "DELETED1", freshness: "orphaned", summaryCount: 1 }],
      });
    } finally {
      app.close();
    }
  });
});
