/**
 * An error that maps directly to an HTTP response. Thrown anywhere, rendered once in the request handler.
 * `reason` is the machine-readable code clients branch on (docs/phase4-api.md §6); when omitted it is derived
 * from the status. Statuses with several causes (502, 503) must pass one explicitly.
 */
export class HttpError extends Error {
  readonly reason: string;

  constructor(
    readonly status: number,
    message: string,
    readonly headers: Record<string, string> = {},
    reason?: string,
  ) {
    super(message);
    this.name = "HttpError";
    this.reason = reason ?? DEFAULT_REASONS[status] ?? "internal_error";
  }
}

const DEFAULT_REASONS: Record<number, string> = {
  400: "invalid_body",
  401: "unauthorized",
  404: "not_found",
  413: "payload_too_large",
  429: "rate_limited",
};

/** Config problems are fatal at startup. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}
