import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { resolveConfig } from "../src/config.js";

describe("resolveConfig", () => {
  it("keeps the default portable vault outside the source tree", () => {
    const config = resolveConfig({ projectRoot: path.join("C:", "workspace", "zotero-summary") });

    expect(config.dataDir).toBe(path.join(os.homedir(), ".zotero-summary", "data"));
    expect(config.localDir).toBe(path.join(os.homedir(), ".zotero-summary", "local"));
  });
});
