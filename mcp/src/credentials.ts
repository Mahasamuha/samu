import { accountsUnavailable, log, requestAccounts } from "@samu/server-kit";

/** A provider credential accounts resolved for the caller (docs/phase4-api.md §3.2). Values are secrets: never log them. */
export interface ApiKeyCredential {
  fields: Record<string, string>;
}

/** Where the server gets the caller's credentials from. An interface so the server can be tested without accounts. */
export interface CredentialSource {
  /**
   * The credentials the caller resolves for `connectors` (all MCP connectors when omitted), by connector id.
   * Connectors the caller has no credential for are absent.
   * @param authorization The internal token as the caller presented it, which accounts verifies again.
   * @throws HttpError 503 `accounts_unavailable` when accounts can't answer.
   */
  resolve(
    authorization: string,
    connectors?: readonly string[],
  ): Promise<Record<string, ApiKeyCredential>>;
}

export interface AccountsCredentialsOptions {
  /** Base URL of the accounts service, without a trailing slash. */
  baseUrl: string;
  /** Sent as `x-samu-service-token`; must equal accounts' ACCOUNTS_MCP_TOKEN. */
  serviceToken: string;
  fetchFn?: typeof fetch;
}

/** `POST /internal/resolve` on the accounts service. Nothing is kept past the call. */
export class AccountsCredentials implements CredentialSource {
  constructor(private readonly options: AccountsCredentialsOptions) {}

  async resolve(
    authorization: string,
    connectors?: readonly string[],
  ): Promise<Record<string, ApiKeyCredential>> {
    const response = await requestAccounts(
      this.options,
      "POST",
      "/internal/resolve",
      { authorization, body: connectors ? { connectors } : {} },
    );
    if (!response.ok) {
      await response.body?.cancel();
      log("accounts_rejected_resolve", { status: response.status });
      throw accountsUnavailable();
    }
    const body = (await response.json().catch(() => undefined)) as
      { resolved?: Record<string, unknown> } | undefined;
    if (typeof body?.resolved !== "object" || body.resolved === null) {
      log("accounts_bad_resolve_response");
      throw accountsUnavailable();
    }
    const credentials: Record<string, ApiKeyCredential> = {};
    for (const [connector, entry] of Object.entries(body.resolved)) {
      const resolved = entry as { auth?: unknown; fields?: unknown };
      if (resolved.auth !== "api_key") continue;
      if (typeof resolved.fields !== "object" || resolved.fields === null)
        continue;
      credentials[connector] = {
        fields: resolved.fields as Record<string, string>,
      };
    }
    return credentials;
  }
}
