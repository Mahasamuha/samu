const DEFAULT_TIMEOUT_MS = 5_000;

export interface OidcDiscoveryOptions {
  /** Issuer exactly as it appears in tokens' `iss` claim; the discovery document must name the same one. */
  issuerUrl: string;
  /** Defaults to the global fetch, looked up on every call. */
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

/**
 * The identity provider's OpenID configuration, fetched lazily and kept after the first success so one process
 * asks once however many consumers (token verifier, userinfo) it has. A failed fetch, an issuer mismatch or an
 * endpoint that fails its check is not kept: the next call fetches again, so a provider that was down or briefly
 * misconfigured recovers without a restart.
 * Errors carry only our own messages, never a response body, so callers can log them.
 */
export class OidcDiscovery {
  private document: Promise<Record<string, unknown>> | undefined;

  constructor(private readonly options: OidcDiscoveryOptions) {}

  /** The `jwks_uri`. Signing keys come from here, so anything but an https URL is refused. */
  jwksUri(): Promise<string> {
    return this.httpsEndpoint("jwks_uri");
  }

  /** The `userinfo_endpoint`. The user's bearer token is sent there, so anything but an https URL is refused. */
  userinfoEndpoint(): Promise<string> {
    return this.httpsEndpoint("userinfo_endpoint");
  }

  private async httpsEndpoint(field: string): Promise<string> {
    const document = await this.load();
    const value = document[field];
    if (typeof value !== "string" || !URL.canParse(value)) {
      this.document = undefined;
      throw new Error(`discovery document has no valid ${field}`);
    }
    if (new URL(value).protocol !== "https:") {
      this.document = undefined;
      throw new Error(`discovery ${field} is not an https URL`);
    }
    return value;
  }

  private load(): Promise<Record<string, unknown>> {
    this.document ??= this.fetchDocument().catch((e: unknown) => {
      this.document = undefined;
      throw e;
    });
    return this.document;
  }

  private async fetchDocument(): Promise<Record<string, unknown>> {
    const issuer = this.options.issuerUrl;
    const response = await (this.options.fetchFn ?? fetch)(
      `${issuer.endsWith("/") ? issuer : `${issuer}/`}.well-known/openid-configuration`,
      {
        signal: AbortSignal.timeout(
          this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        ),
      },
    ).catch((e: unknown) => {
      throw new Error(
        `discovery failed: ${e instanceof Error ? e.name : "error"}`,
      );
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`discovery returned ${response.status}`);
    }
    const document = (await response.json().catch(() => undefined)) as
      Record<string, unknown> | null | undefined;
    if (typeof document !== "object" || document === null)
      throw new Error("discovery document is not a JSON object");
    if (document.issuer !== issuer)
      throw new Error("discovery issuer does not match the configured issuer");
    return document;
  }
}
