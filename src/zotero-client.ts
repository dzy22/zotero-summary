import { AppError } from "./errors.js";
import type { ZoteroEnvelope } from "./types.js";

export interface ZoteroResponse<T> {
  data: T;
  libraryVersion: number;
  apiVersion: string;
  schemaVersion: string | null;
}

function headerNumber(headers: Headers, name: string): number {
  const value = Number(headers.get(name) ?? 0);
  return Number.isFinite(value) ? value : 0;
}

export class ZoteroLocalClient {
  constructor(
    private readonly baseURL: string,
    private readonly userID = "0",
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  prefix(): string {
    return `/users/${encodeURIComponent(this.userID)}`;
  }

  configuredIdentity(): { identity: string; type: "user"; id: number; name: string } | null {
    const id = Number(this.userID);
    return Number.isFinite(id) && id > 0
      ? { identity: `zotero:user:${id}`, type: "user", id, name: `Zotero user ${id}` }
      : null;
  }

  private async get<T>(pathOrURL: string): Promise<{ data: T; headers: Headers; url: string }> {
    const url = pathOrURL.startsWith("http") ? pathOrURL : `${this.baseURL}${pathOrURL}`;
    const target = new URL(url);
    const base = new URL(this.baseURL);
    if (target.origin !== base.origin)
      throw new AppError(
        "conflict",
        "Zotero pagination link escaped the configured Local API origin",
        { url, expectedOrigin: base.origin },
      );
    let response: Response | null = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        response = await this.fetcher(url, {
          method: "GET",
          headers: { "Zotero-API-Version": "3", Accept: "application/json" },
        });
      } catch (error) {
        if (attempt === 3)
          throw new AppError(
            "zotero-unavailable",
            "Zotero Local API is unavailable",
            { url, cause: String(error) },
            true,
          );
        await new Promise((resolve) => setTimeout(resolve, attempt * 100));
        continue;
      }
      if (response.status !== 429 && response.status !== 503) break;
      if (attempt === 3) break;
      const seconds = Number(
        response.headers.get("Retry-After") ?? response.headers.get("Backoff") ?? 0,
      );
      await new Promise((resolve) =>
        setTimeout(resolve, Math.max(100, Math.min(seconds * 1000, 5000))),
      );
    }
    if (!response)
      throw new AppError(
        "zotero-unavailable",
        "Zotero Local API returned no response",
        { url },
        true,
      );
    if (!response.ok) {
      throw new AppError(
        response.status === 403 ? "zotero-unavailable" : "conflict",
        `Zotero Local API returned HTTP ${response.status}`,
        { url, status: response.status, body: await response.text() },
        response.status === 429 || response.status >= 500,
      );
    }
    return { data: (await response.json()) as T, headers: response.headers, url };
  }

  async probe(): Promise<{ ok: true; apiVersion: string; schemaVersion: string | null }> {
    const url = `${this.baseURL}/`;
    let response: Response;
    try {
      response = await this.fetcher(url, {
        method: "GET",
        headers: { "Zotero-API-Version": "3", Accept: "application/json, text/plain" },
      });
    } catch (error) {
      throw new AppError(
        "zotero-unavailable",
        "Zotero Local API is unavailable",
        { url, cause: String(error) },
        true,
      );
    }
    if (!response.ok) {
      throw new AppError(
        "zotero-unavailable",
        `Zotero Local API probe returned HTTP ${response.status}`,
        { url, status: response.status, body: await response.text() },
        response.status >= 500,
      );
    }
    await response.text();
    return {
      ok: true,
      apiVersion: response.headers.get("Zotero-API-Version") ?? "3",
      schemaVersion: response.headers.get("Zotero-Schema-Version"),
    };
  }

  async all<T extends Record<string, unknown>>(
    resource: "collections" | "items",
    since?: number,
  ): Promise<ZoteroResponse<Array<ZoteroEnvelope<T>>>> {
    const params = new URLSearchParams({ format: "json" });
    if (resource === "items") params.set("includeTrashed", "1");
    if (since !== undefined) params.set("since", String(since));
    let next: string | null = `${this.baseURL}${this.prefix()}/${resource}?${params}`;
    const data: Array<ZoteroEnvelope<T>> = [];
    let libraryVersion = 0;
    let apiVersion = "3";
    let schemaVersion: string | null = null;
    while (next) {
      const page = await this.get<Array<ZoteroEnvelope<T>>>(next);
      data.push(...page.data);
      libraryVersion = headerNumber(page.headers, "Last-Modified-Version");
      apiVersion = page.headers.get("Zotero-API-Version") ?? apiVersion;
      schemaVersion = page.headers.get("Zotero-Schema-Version") ?? schemaVersion;
      next = this.nextLink(page.headers.get("Link"));
    }
    return { data, libraryVersion, apiVersion, schemaVersion };
  }

  async deleted(
    since: number,
  ): Promise<ZoteroResponse<{ collections: string[]; items: string[] }>> {
    const result = await this.get<Record<string, unknown>>(
      `${this.prefix()}/deleted?since=${encodeURIComponent(String(since))}`,
    );
    return {
      data: {
        collections: Array.isArray(result.data.collections)
          ? result.data.collections.map(String)
          : [],
        items: Array.isArray(result.data.items) ? result.data.items.map(String) : [],
      },
      libraryVersion: headerNumber(result.headers, "Last-Modified-Version"),
      apiVersion: result.headers.get("Zotero-API-Version") ?? "3",
      schemaVersion: result.headers.get("Zotero-Schema-Version"),
    };
  }

  nextLink(link: string | null): string | null {
    if (!link) return null;
    for (const part of link.split(",")) {
      const match = part.match(/<([^>]+)>;\s*rel=["']?next["']?/i);
      if (match?.[1]) return match[1];
    }
    return null;
  }
}
