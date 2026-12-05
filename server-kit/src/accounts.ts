import { createHash, timingSafeEqual } from "node:crypto";
import { HttpError } from "./errors.js";
import { log } from "./log.js";

/** Header carrying a unit's service token on calls to the accounts service. */
export const SERVICE_TOKEN_HEADER = "x-samu-service-token";

/**
 * Compares a presented service token with the expected one in constant time. Both sides are hashed first, so the
 * comparison runs over equal-length digests and doesn't branch on the length.
 */
export function tokenMatches(
  presented: string | undefined,
  expected: string,
): boolean {
  // A missing header is compared as the empty string, so it costs the same as a wrong one; it never matches.
  const equal = timingSafeEqual(digest(presented ?? ""), digest(expected));
  return equal && presented !== undefined;
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

const ACCOUNTS_TIMEOUT_MS = 5_000;

/** The error for any failure to get a usable answer from accounts. */
export function accountsUnavailable(): HttpError {
  return new HttpError(
    503,
    "Accounts service unavailable",
    {},
    "accounts_unavailable",
  );
}

/**
 * A fetch failure for the log: the error's name plus the code of its cause when it has one (`ECONNREFUSED`,
 * `ENOTFOUND`). Never the message: it can carry the URL, which names hosts.
 */
export function describeFetchError(e: unknown): string {
  if (!(e instanceof Error)) return "unknown error";
  const code = (e.cause as { code?: unknown } | undefined)?.code;
  return typeof code === "string" ? `${e.name} ${code}` : e.name;
}

export interface AccountsRequestOptions {
  /** Base URL of the accounts service, without a trailing slash. */
  baseUrl: string;
  /** Sent in `SERVICE_TOKEN_HEADER`. */
  serviceToken: string;
  fetchFn?: typeof fetch;
}

/**
 * One request to the accounts service with the service token and a 5 s timeout. Callers decide what a status
 * means; only an unreachable service is handled here.
 * @param path Starts with `/`, e.g. `/internal/virtual-key`.
 * @param init.authorization The caller's own Authorization header, which accounts verifies again.
 * @param init.body Sent as JSON.
 * @throws HttpError 503 `accounts_unavailable` when the service can't be reached or doesn't answer in time.
 */
export async function requestAccounts(
  options: AccountsRequestOptions,
  method: string,
  path: string,
  init: { authorization?: string; body?: unknown } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    [SERVICE_TOKEN_HEADER]: options.serviceToken,
  };
  if (init.authorization !== undefined)
    headers.authorization = init.authorization;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  try {
    return await (options.fetchFn ?? fetch)(`${options.baseUrl}${path}`, {
      method,
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(ACCOUNTS_TIMEOUT_MS),
    });
  } catch (e) {
    log("accounts_unreachable", { error: describeFetchError(e) });
    throw accountsUnavailable();
  }
}
