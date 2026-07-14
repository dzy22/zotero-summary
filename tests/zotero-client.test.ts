import { describe, expect, it } from "vite-plus/test";
import { ZoteroLocalClient } from "../src/zotero-client.js";

describe("Zotero Local API client", () => {
  it("accepts the real Local API plain-text probe response", async () => {
    const fetcher: typeof fetch = async (_input, init) => {
      expect(init?.method).toBe("GET");
      return new Response("Nothing to see here.", {
        status: 200,
        headers: { "Zotero-API-Version": "3", "Zotero-Schema-Version": "42" },
      });
    };
    await expect(
      new ZoteroLocalClient("http://localhost:23119/api", "0", fetcher).probe(),
    ).resolves.toEqual({ ok: true, apiVersion: "3", schemaVersion: "42" });
  });

  it("only issues GET requests and follows pagination", async () => {
    const methods: string[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      methods.push(init?.method ?? "GET");
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers({ "Last-Modified-Version": "7", "Zotero-API-Version": "3" });
      if (!url.includes("start=2"))
        headers.set("Link", '<http://localhost:23119/api/users/0/collections?start=2>; rel="next"');
      const body = url.includes("start=2")
        ? [{ key: "B", version: 7, data: { name: "B" } }]
        : [{ key: "A", version: 6, data: { name: "A" } }];
      return new Response(JSON.stringify(body), { status: 200, headers });
    };
    const result = await new ZoteroLocalClient("http://localhost:23119/api", "0", fetcher).all(
      "collections",
    );
    expect(result.data.map((entry) => entry.key)).toEqual(["A", "B"]);
    expect(methods).toEqual(["GET", "GET"]);
  });
});
