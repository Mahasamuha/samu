import type { ServerResponse } from "node:http";
import { HttpError, log } from "@samu/server-kit";

const REQUEST_TIMEOUT_MS = 5_000;

export interface AccountsClientOptions {
  /** Base URL of the accounts service, without a trailing slash. */
  baseUrl: string;
  /** Sent as `x-samu-service-token`; must equal accounts' ACCOUNTS_GATEWAY_TOKEN. */
  serviceToken: string;
  fetchFn?: typeof fetch;
}

/**
 * The gateway's way into the accounts service: every request carries the service token and a timeout.
 * Callers decide what a status means; only an unreachable service is handled here.
 */
export class AccountsClient {
  private readonly fetchFn: typeof fetch;

  constructor(private readonly options: AccountsClientOptions) {
    this.fetchFn = options.fetchFn ?? fetch;
  }

  /**
   * @param path Starts with `/`, e.g. `/internal/virtual-key`.
   * @param init.authorization The caller's own Authorization header, which accounts verifies again.
   * @param init.body Sent as JSON.
   * @throws HttpError 503 `accounts_unavailable` when the service can't be reached or doesn't answer in time.
   */
  async request(
    method: string,
    path: string,
    init: { authorization?: string; body?: unknown } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = {
      "x-samu-service-token": this.options.serviceToken,
    };
    if (init.authorization !== undefined)
      headers.authorization = init.authorization;
    if (init.body !== undefined) headers["content-type"] = "application/json";
    try {
      return await this.fetchFn(`${this.options.baseUrl}${path}`, {
        method,
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (e) {
      log("accounts_unreachable", { error: String(e) });
      throw accountsUnavailable();
    }
  }
}

/** The error for any failure to get a usable answer from accounts. */
export function accountsUnavailable(): HttpError {
  return new HttpError(
    503,
    "Accounts service unavailable",
    {},
    "accounts_unavailable",
  );
}

/** Accounts statuses that mean the services are misconfigured, not that the person did something wrong. */
function isAccountsFailure(status: number): boolean {
  return status >= 500 || status === 401 || status === 403;
}

/**
 * Forwards a control-plane request to accounts and relays the answer. Statuses 400-499 (other than 401 and 403,
 * which with a token the gateway just accepted mean misconfiguration) keep their status and body; failures are
 * 503 `accounts_unavailable`. Only `content-type` comes back from accounts. A 204 has no body.
 * @param body Parsed JSON for PUT, undefined for GET and DELETE.
 * @returns The status sent to the phone.
 */
export async function relayToAccounts(
  accounts: AccountsClient,
  method: string,
  path: string,
  authorization: string,
  body: unknown,
  res: ServerResponse,
): Promise<number> {
  const response = await accounts.request(method, path, {
    authorization,
    body,
  });
  if (isAccountsFailure(response.status)) {
    await response.body?.cancel();
    log("accounts_rejected_request", { path, status: response.status });
    throw accountsUnavailable();
  }
  if (response.status === 204) {
    res.writeHead(204, { "cache-control": "no-store" });
    res.end();
    return 204;
  }
  const payload = Buffer.from(await response.arrayBuffer());
  res.writeHead(response.status, {
    "content-type": response.headers.get("content-type") ?? "application/json",
    "cache-control": "no-store",
  });
  res.end(payload);
  return response.status;
}
