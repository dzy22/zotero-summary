import {
  access,
  copyFile,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { canonicalize, revisionHash } from "./hash.js";
import { AppError } from "./errors.js";
import { compactCollection, compactItem, isSummaryItemType } from "./mirror.js";
import type {
  CollectionDocument,
  ItemDocument,
  LibraryDocument,
  ManualDocument,
  SummaryDocument,
  VaultManifest,
} from "./types.js";

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

async function readJSON<T>(file: string): Promise<T> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch (error) {
    throw new AppError("vault-error", `Cannot read vault file: ${file}`, {
      file,
      cause: String(error),
    });
  }
}

export class PortableVault {
  constructor(public readonly root: string) {}

  async init(): Promise<VaultManifest> {
    await mkdir(this.root, { recursive: true });
    const file = path.join(this.root, "vault.json");
    if (await exists(file)) return readJSON<VaultManifest>(file);
    const now = new Date().toISOString();
    const manifest: VaultManifest = {
      schemaVersion: "1.0",
      formatVersion: 1,
      createdAt: now,
      updatedAt: now,
    };
    await this.atomicJSON(file, manifest);
    return manifest;
  }

  librarySlug(identity: string): string {
    const match = identity.match(/^zotero:(user|group):(\d+)$/);
    if (!match) throw new AppError("vault-error", "Unsafe library identity", { identity });
    return `zotero-${match[1]}-${match[2]}`;
  }

  libraryDir(identity: string): string {
    return path.join(this.root, "libraries", this.librarySlug(identity));
  }

  async atomicJSON(file: string, value: unknown): Promise<void> {
    await mkdir(path.dirname(file), { recursive: true });
    const temp = `${file}.tmp-${process.pid}-${randomUUID()}`;
    const text = `${canonicalize(value)}\n`;
    try {
      await writeFile(temp, text, { encoding: "utf8", flag: "wx" });
      await rename(temp, file);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw new AppError("vault-error", `Cannot atomically write vault file: ${file}`, {
        file,
        cause: String(error),
      });
    }
  }

  async touchManifest(): Promise<void> {
    const file = path.join(this.root, "vault.json");
    const manifest = await readJSON<VaultManifest>(file);
    await this.atomicJSON(file, { ...manifest, updatedAt: new Date().toISOString() });
  }

  async writeLibrary(document: LibraryDocument): Promise<void> {
    await this.atomicJSON(path.join(this.libraryDir(document.identity), "library.json"), document);
    await this.touchManifest();
  }

  async writeCollection(document: CollectionDocument): Promise<void> {
    await this.atomicJSON(
      path.join(this.libraryDir(document.libraryIdentity), "collections", `${document.key}.json`),
      compactCollection(document),
    );
  }

  async writeItem(document: ItemDocument): Promise<void> {
    const prefix = document.key.slice(0, 2) || "__";
    await this.atomicJSON(
      path.join(this.libraryDir(document.libraryIdentity), "items", prefix, `${document.key}.json`),
      compactItem(document),
    );
  }

  async removeItem(identity: string, key: string): Promise<void> {
    const prefix = key.slice(0, 2) || "__";
    await rm(path.join(this.libraryDir(identity), "items", prefix, `${key}.json`), { force: true });
  }

  async compactMirror(
    identity: string,
  ): Promise<{ collections: number; items: number; removedItems: number }> {
    const collections = await this.collections(identity);
    const items = await this.items(identity);
    for (const collection of collections) await this.writeCollection(collection);
    let kept = 0;
    let removed = 0;
    for (const item of items) {
      if (isSummaryItemType(item.itemType)) {
        await this.writeItem(item);
        kept++;
      } else {
        await this.removeItem(identity, item.key);
        removed++;
      }
    }
    return { collections: collections.length, items: kept, removedItems: removed };
  }

  async writeSummary(document: SummaryDocument): Promise<string> {
    const file = path.join(
      this.libraryDir(document.libraryIdentity),
      "summaries",
      document.collectionKey,
      revisionHash(document.inputRevision),
      `${revisionHash(document.summaryRevision)}.json`,
    );
    if (!(await exists(file))) await this.atomicJSON(file, document);
    return file;
  }

  async writeManual(document: ManualDocument): Promise<string> {
    const file = path.join(
      this.libraryDir(document.libraryIdentity),
      "manual",
      document.collectionKey,
      `${revisionHash(document.manualRevision)}.json`,
    );
    if (!(await exists(file))) await this.atomicJSON(file, document);
    return file;
  }

  async listLibraries(): Promise<LibraryDocument[]> {
    const root = path.join(this.root, "libraries");
    if (!(await exists(root))) return [];
    const entries = await readdir(root, { withFileTypes: true });
    const result: LibraryDocument[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const file = path.join(root, entry.name, "library.json");
      if (await exists(file)) result.push(await readJSON<LibraryDocument>(file));
    }
    return result.sort((a, b) => a.identity.localeCompare(b.identity));
  }

  async readDocuments<T>(root: string): Promise<T[]> {
    if (!(await exists(root))) return [];
    const result: T[] = [];
    const walk = async (directory: string) => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) await walk(file);
        else if (entry.isFile() && entry.name.endsWith(".json"))
          result.push(await readJSON<T>(file));
      }
    };
    await walk(root);
    return result;
  }

  collections(identity: string): Promise<CollectionDocument[]> {
    return this.readDocuments(path.join(this.libraryDir(identity), "collections"));
  }

  items(identity: string): Promise<ItemDocument[]> {
    return this.readDocuments(path.join(this.libraryDir(identity), "items"));
  }

  summaries(identity: string): Promise<SummaryDocument[]> {
    return this.readDocuments(path.join(this.libraryDir(identity), "summaries"));
  }

  manuals(identity: string): Promise<ManualDocument[]> {
    return this.readDocuments(path.join(this.libraryDir(identity), "manual"));
  }

  async verify(): Promise<{
    schemaVersion: "1.0";
    ok: boolean;
    files: number;
    errors: Array<{ file: string; reason: string }>;
  }> {
    const errors: Array<{ file: string; reason: string }> = [];
    let files = 0;
    const walk = async (directory: string) => {
      if (!(await exists(directory))) return;
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) await walk(file);
        else if (entry.isFile() && entry.name.endsWith(".json")) {
          files++;
          try {
            const text = await readFile(file, "utf8");
            const parsed = JSON.parse(text) as Record<string, unknown>;
            if (!parsed.schemaVersion) errors.push({ file, reason: "schema-version-missing" });
            if (`${canonicalize(parsed)}\n` !== text)
              errors.push({ file, reason: "non-canonical-json" });
          } catch (error) {
            errors.push({ file, reason: String(error) });
          }
        }
      }
    };
    await walk(this.root);
    return { schemaVersion: "1.0", ok: errors.length === 0, files, errors };
  }

  async installSkill(source: string, targetRoot: string): Promise<string> {
    const target = path.resolve(targetRoot, "use-zotero-summaries");
    const sourceRoot = path.resolve(source);
    if (target === sourceRoot || target.startsWith(`${sourceRoot}${path.sep}`)) {
      throw new AppError(
        "invalid-arguments",
        "Skill target must not be inside the source skill directory",
        { target },
      );
    }
    const copy = async (from: string, to: string) => {
      await mkdir(to, { recursive: true });
      for (const entry of await readdir(from, { withFileTypes: true })) {
        const src = path.join(from, entry.name);
        const dst = path.join(to, entry.name);
        if (entry.isDirectory()) await copy(src, dst);
        else if (entry.isFile()) await copyFile(src, dst);
      }
    };
    await copy(sourceRoot, target);
    return target;
  }
}
