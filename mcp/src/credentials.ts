import { accountsUnavailable, log, requestAccounts } from "@samu/server-kit";

/** A provider credential accounts resolved for the caller (docs/phase4-api.md §3.2). Values are secrets: never log them. */
export interface ApiKeyCredential {
  fields: Record<string, string>;
}

/** An OAuth connection accounts resolved for the caller: a live access token for the upstream MCP server. A secret. */
export interface OAuthCredential {
  accessToken: string;
  /** The upstream MCP URL; https only. */
  upstreamUrl: string;
  /** Names of the upstream tools this server may call (the catalog's allowlist). */
  tools: readonly string[];
}

export type Credential = ApiKeyCredential | OAuthCredential;

/** What accounts says about an OAuth connection after an upstream 401. */
export type ConnectionStatus = "active" | "needs_reconnect";

/** The fields of an API-key credential; undefined for anything else (absent, or an OAuth connection). */
export function apiKeyFields(
  credential: Credential | undefined,
): Record<string, string> | undefined {
  return credential && "fields" in credential ? credential.fields : undefined;
}

/** The OAuth connection; undefined for anything else. */
export function oauthConnection(
  credential: Credential | undefined,
): OAuthCredential | undefined {
  return credential && "accessToken" in credential ? credential : undefined;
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
  ): Promise<Record<string, Credential>>;

  /**
   * Tells accounts an OAuth upstream rejected the caller's token, so it can refresh once and mark the connection
   * `needs_reconnect` if that fails (docs/phase4-api.md §3.2).
   * @returns `needs_reconnect` when the connection is dead, `active` when it may still work (try again).
   * @throws HttpError 503 `accounts_unavailable` when accounts can't answer.
   */
  markNeedsReconnect(
    authorization: string,
    connector: string,
  ): Promise<ConnectionStatus>;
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
  ): Promise<Record<string, Credential>> {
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
    const credentials: Record<string, Credential> = {};
    for (const [connector, entry] of Object.entries(body.resolved)) {
      const credential = parseEntry(entry);
      if (credential) credentials[connector] = credential;
    }
    return credentials;
  }

  async markNeedsReconnect(
    authorization: string,
    connector: string,
  ): Promise<ConnectionStatus> {
    const response = await requestAccounts(
      this.options,
      "POST",
      `/internal/connections/${encodeURIComponent(connector)}/needs-reconnect`,
      { authorization },
    );
    if (!response.ok) {
      await response.body?.cancel();
      log("accounts_rejected_needs_reconnect", {
        connector,
        status: response.status,
      });
      throw accountsUnavailable();
    }
    const body = (await response.json().catch(() => undefined)) as
      { status?: unknown } | undefined;
    if (body?.status !== "active" && body?.status !== "needs_reconnect") {
      log("accounts_bad_needs_reconnect_response", { connector });
      throw accountsUnavailable();
    }
    return body.status;
  }
}

/** One resolve entry: an API key with string fields, or an OAuth connection with an https upstream. Anything else is dropped. */
function parseEntry(entry: unknown): Credential | undefined {
  const resolved = entry as Record<string, unknown> | null;
  if (typeof resolved !== "object" || resolved === null) return undefined;
  if (resolved.auth === "api_key") {
    const { fields } = resolved;
    if (typeof fields !== "object" || fields === null) return undefined;
    return { fields: fields as Record<string, string> };
  }
  if (resolved.auth === "oauth_mcp") {
    const { accessToken, upstreamUrl, tools } = resolved;
    if (typeof accessToken !== "string" || accessToken === "") return undefined;
    if (typeof upstreamUrl !== "string" || !isHttps(upstreamUrl))
      return undefined;
    if (typeof tools !== "object" || tools === null) return undefined;
    return { accessToken, upstreamUrl, tools: Object.keys(tools) };
  }
  return undefined;
}

function isHttps(value: string): boolean {
  return URL.canParse(value) && new URL(value).protocol === "https:";
}
