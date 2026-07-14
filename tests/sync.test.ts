import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { ZoteroLocalClient } from "../src/zotero-client.js";
import { PortableVault } from "../src/vault.js";
import { IndexDatabase } from "../src/database.js";
import { SyncEngine } from "../src/sync.js";

function response(body: unknown, version: number): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Last-Modified-Version": String(version),
      "Zotero-API-Version": "3",
      "Zotero-Schema-Version": "99",
    },
  });
}

describe("sync engine", () => {
  it("performs a full sync followed by versioned updates and deletions", async () => {
    let phase: "full" | "incremental" = "full";
    const requests: string[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      expect(init?.method).toBe("GET");
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requests.push(url);
      if (url.endsWith("/api/")) return response({}, phase === "full" ? 10 : 11);
      if (url.includes("/deleted")) return response({ collections: [], items: ["ITEM0001"] }, 11);
      if (url.includes("/collections")) {
        const name = phase === "full" ? "Original" : "Renamed";
        return response(
          [
            {
              key: "ROOT0001",
              version: phase === "full" ? 10 : 11,
              library: { type: "user", id: 42, name: "Test" },
              data: {
                key: "ROOT0001",
                version: phase === "full" ? 10 : 11,
                name,
                parentCollection: false,
              },
            },
          ],
          phase === "full" ? 10 : 11,
        );
      }
      if (url.includes("/items")) {
        if (phase === "incremental") return response([], 11);
        return response(
          [
            {
              key: "ITEM0001",
              version: 10,
              library: { type: "user", id: 42, name: "Test" },
              data: {
                key: "ITEM0001",
                version: 10,
                itemType: "journalArticle",
                title: "Paper",
                abstractNote: "Abstract",
                creators: [],
                date: "2024",
                collections: ["ROOT0001"],
                tags: [{ tag: "not mirrored" }],
              },
            },
            {
              key: "NOTE0001",
              version: 10,
              library: { type: "user", id: 42, name: "Test" },
              data: {
                key: "NOTE0001",
                version: 10,
                itemType: "note",
                note: "not mirrored",
                collections: ["ROOT0001"],
              },
            },
            {
              key: "ATTACH01",
              version: 10,
              library: { type: "user", id: 42, name: "Test" },
              data: {
                key: "ATTACH01",
                version: 10,
                itemType: "attachment",
                path: "secret.pdf",
                collections: [],
              },
            },
          ],
          10,
        );
      }
      throw new Error(`Unexpected URL ${url}`);
    };
    const root = await mkdtemp(path.join(os.tmpdir(), "sync-"));
    const vault = new PortableVault(path.join(root, "data"));
    await vault.init();
    const db = new IndexDatabase(path.join(root, "local", "index.sqlite3"));
    try {
      const engine = new SyncEngine(
        new ZoteroLocalClient("http://localhost:23119/api", "0", fetcher),
        vault,
        db,
      );
      expect(await engine.run({ full: true })).toMatchObject({
        mode: "full",
        libraryIdentity: "zotero:user:42",
        libraryVersion: 10,
        zoteroWrites: false,
      });
      expect(db.collection("zotero:user:42", "ROOT0001")?.name).toBe("Original");
      expect(db.item("zotero:user:42", "ITEM0001")?.deleted).toBe(false);
      expect(db.item("zotero:user:42", "NOTE0001")).toBeNull();
      expect(db.item("zotero:user:42", "ATTACH01")).toBeNull();
      expect(db.item("zotero:user:42", "ITEM0001")).not.toHaveProperty("raw");
      phase = "incremental";
      expect(await engine.run()).toMatchObject({
        mode: "incremental",
        libraryVersion: 11,
        deletedItems: 1,
      });
      expect(db.collection("zotero:user:42", "ROOT0001")?.name).toBe("Renamed");
      expect(db.item("zotero:user:42", "ITEM0001")?.deleted).toBe(true);
      expect(requests.some((url) => url.includes("since=10"))).toBe(true);
    } finally {
      db.close();
    }
  });
});
