import path from "node:path";
import os from "node:os";

export interface AppConfig {
  projectRoot: string;
  dataDir: string;
  localDir: string;
  zoteroBaseURL: string;
  zoteroUserID: string;
}

export function resolveConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const projectRoot = overrides.projectRoot ?? process.cwd();
  return {
    projectRoot,
    dataDir: path.resolve(
      overrides.dataDir ??
        process.env.ZOTERO_SUMMARY_DATA_DIR ??
        path.join(os.homedir(), ".zotero-summary", "data"),
    ),
    localDir: path.resolve(
      overrides.localDir ??
        process.env.ZOTERO_SUMMARY_LOCAL_DIR ??
        path.join(os.homedir(), ".zotero-summary", "local"),
    ),
    zoteroBaseURL: (
      overrides.zoteroBaseURL ??
      process.env.ZOTERO_LOCAL_API ??
      "http://localhost:23119/api"
    ).replace(/\/$/, ""),
    zoteroUserID: overrides.zoteroUserID ?? process.env.ZOTERO_USER_ID ?? "0",
  };
}
