export type ErrorCode =
  | "invalid-arguments"
  | "not-found"
  | "collection-ambiguous"
  | "conflict"
  | "stale-job"
  | "zotero-unavailable"
  | "library-identity-unavailable"
  | "vault-error"
  | "partial-success"
  | "internal-error";

export class AppError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly details: Record<string, unknown> = {},
    public readonly retryable = false,
  ) {
    super(message);
    this.name = "AppError";
  }

  exitCode(): number {
    if (this.code === "invalid-arguments") return 2;
    if (this.code === "not-found" || this.code === "collection-ambiguous") return 3;
    if (this.code === "conflict" || this.code === "stale-job") return 4;
    if (this.code === "zotero-unavailable" || this.code === "library-identity-unavailable")
      return 5;
    if (this.code === "vault-error") return 6;
    if (this.code === "partial-success") return 7;
    return 10;
  }

  json() {
    return {
      schemaVersion: "1.0",
      ok: false,
      error: {
        code: this.code,
        message: this.message,
        details: this.details,
        retryable: this.retryable,
      },
    };
  }
}
