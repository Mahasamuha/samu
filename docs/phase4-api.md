# Phase 4 API contract

Status: draft for review, 2026-11-30. The contract every phase 4 work package codes against (`docs/phase4-implementation.md`). Design and rationale: `docs/phase4-plan.md`. Server and app work can proceed in parallel against this file; a change to it is a change to every WP that uses it, so make it here first.

Placeholders only: `<gateway-host>`, `<constellation-mcp-url>` and similar stand for deployment values that live in untracked env files.

## 1. Conventions

- **Identifiers.** Connector ids match `^[a-z][a-z0-9_]{0,31}$`. Principal, credential and grant ids are UUIDs (v4). A principal's id is internal to Samu; the identity provider's `sub` never leaves the accounts service except in logs.
- **JSON.** Request and response bodies are JSON objects, `content-type: application/json`, camelCase keys. Timestamps are ISO 8601 UTC strings.
- **Errors.** The gateway's existing envelope, plus a machine-readable `reason`:
  ```json
  { "error": { "message": "No language model access", "code": 403, "reason": "no_model_access" } }
  ```
  `code` stays the HTTP status (as today); `reason` is one of §6. Clients branch on `reason`, never on `message`.
- **Write-only secrets.** No route, public or internal, returns a secret to anything but the MCP service's resolve call (§3.2). Responses to credential writes carry status only.
- **Path matching.** The gateway matches the raw request target (as today, `gateway/src/index.ts`) against the method + pattern table in §2. Path parameters are validated against the id patterns above before anything is forwarded; a mismatch is a 404, like any unlisted route.

## 2. Public routes (gateway)

All require `Authorization: Bearer <access token>` except where marked public. Every row is added to the allowlist in `docs/plan.md` §2 when its WP ships, not before.

| Method and path | Auth | WP | Upstream | Rate limit |
|---|---|---|---|---|
| `GET /healthz` | public | existing | none | none |
| `POST /v1/responses` | bearer | existing; VK lookup in WP-2 | Bifrost | standard |
| `POST /mcp` | bearer | existing; bearer forwarded in WP-3 | MCP service | standard |
| `GET /connectors` | bearer | WP-3 | accounts | standard |
| `PUT /credentials/{connector}` | bearer | WP-3 | accounts | standard + write |
| `DELETE /credentials/{connector}` | bearer | WP-3 (API key), WP-6 (OAuth) | accounts | standard + write |
| `GET /grants` | bearer | WP-4 | accounts | standard |
| `POST /grants` | bearer | WP-4 | accounts | standard + write |
| `DELETE /grants/{grantId}` | bearer | WP-4 | accounts | standard + write |
| `POST /connect/{connector}/start` | bearer | WP-6 | accounts | standard + write |
| `POST /connect/{connector}/finish` | bearer | WP-6 | accounts | standard + write |
| `GET /oauth/client-metadata.json` | **public** | WP-6 | none (gateway builds it) | none |

Rate limits: *standard* is today's per-subject limiter (`RATE_LIMIT_PER_MINUTE`, `RATE_LIMIT_BURST`). *Write* is a second per-subject limiter (`RATE_LIMIT_WRITE_PER_MINUTE`, default 5; `RATE_LIMIT_WRITE_BURST`, default 3), taken in addition.

The public `GET /connect/callback` of the first WP-6 build was replaced on 2026-12-02 by `POST /connect/{connector}/finish`: the authorization server redirects straight to the app (RFC 8252), which hands the result to the gateway with the user's token. The gateway's redirect to the app had been dropped by Chrome, because the authorization server's consent page limits its form's redirect chain (CSP `form-action`) to the registered redirect URI's origin (`docs/phase4-notes.md`).

### Forwarding

- To accounts, the gateway forwards the phone's `Authorization` header unchanged; accounts verifies it itself (§3). There is no principal header.
- To the MCP service, the gateway sends `Authorization: Bearer <internal token>` (§3.3) instead of the phone's token. It gets that token from accounts by exchanging the phone's token; the phone's token never reaches MCP and the gateway can't mint internal tokens.
- To accounts it also sends `x-samu-service-token: <ACCOUNTS_GATEWAY_TOKEN>`.
- Control routes keep their path: `GET /connectors` at the gateway is `GET /connectors` at accounts.
- Responses: only `content-type` is forwarded from upstream (non-negotiable, unchanged). A 204 is passed through with no body.
- Accounts unreachable or 5xx: 503 `accounts_unavailable`.

### `POST /v1/responses` (changed in WP-2)

The gateway looks up the principal's virtual key with `GET /internal/virtual-key` (§3.1), caching the result per `sub` for 60 s. With no key, the phone gets 403 `no_model_access`. On an upstream 401 or 403 (still returned to the phone as 502), the gateway drops that `sub`'s cache entry, so a revoked key is seen on the next request. Everything else is unchanged: SSE pass-through, body log, the error mapping.

### `GET /connectors`

```json
{
  "connectors": [
    {
      "id": "plex",
      "name": "Plex",
      "auth": "api_key",
      "shareable": true,
      "fields": [
        { "name": "token", "label": "Plex token", "secret": true, "required": true },
        { "name": "url", "label": "Server URL", "secret": false, "required": true },
        { "name": "tlsName", "label": "Certificate name", "secret": false, "required": false },
        { "name": "musicSection", "label": "Music library", "secret": false, "required": false }
      ],
      "status": "shared",
      "sharedBy": { "displayName": "Owner Name" },
      "updatedAt": null
    }
  ]
}
```

- `auth`: `none`, `api_key` or `oauth_mcp`. `shareable` is `auth == "api_key"`.
- `fields`: `api_key` connectors only; omitted otherwise. A non-secret field is still write-only: it is never echoed back.
- `status`, by resolution order (`docs/phase4-plan.md` §3):
  - `own`: the principal has their own credential. For OAuth, the connection is active.
  - `needs_reconnect`: own OAuth connection whose refresh the authorization server refused with `invalid_grant`, or (WP-7) whose upstream returned 401. Any other answer (another OAuth error such as `invalid_client`, a 429, a 5xx, a timeout) doesn't change the status: those say nothing about the person's grant, and `invalid_client` can come from the authorization server failing to fetch the client metadata document.
  - `shared`: no own credential; an explicit or wildcard grant resolves. `sharedBy` is set.
  - `available`: nothing resolves; the principal can add their own.
  - `unavailable`: the connector isn't configured in this deployment (e.g. an `oauth_mcp` connector with no upstream URL in env). Shown greyed out.
- `sharedBy`: only with `status: "shared"`; `null` otherwise. The display name is all a grantee learns about the credential.
- `updatedAt`: when the own credential was last set; `null` unless `own` or `needs_reconnect`.

### `PUT /credentials/{connector}`

Request:

```json
{ "fields": { "apiKey": "<value>" } }
```

- Field names come from the catalog (§5). Unknown or missing required fields: 400 `invalid_fields` (message names the field, never echoes a value). Values are strings, trimmed, at most 4,096 characters each.
- Also 400 `invalid_fields`: any value starting with `env.` (Bifrost resolves such a value from its own environment, so a stored `anthropic.apiKey` of `env.ANTHROPIC_API_KEY` would be replaced by whatever key is in Bifrost's environment); `anthropic.apiKey` not matching `sk-ant-…`; and a plex `url` that isn't https, carries credentials, a query or a path, or points at a loopback or link-local address (private LAN addresses are allowed).
- Connector not `api_key`: 409 `wrong_auth_kind`. Unknown connector: 404 `unknown_connector`.
- Keys are not tested against the provider in phase 4. A wrong key shows up on first use.
- `anthropic` only: accounts creates or replaces the Bifrost provider key and re-pins every affected virtual key (§4) before responding.

Response 200:

```json
{ "connector": "brave", "status": "own", "updatedAt": "2026-11-30T12:00:00Z" }
```

### `DELETE /credentials/{connector}`

Removes the principal's own API key (and its grants, by cascade) or OAuth connection. For an OAuth connection, the upstream refresh token is revoked first when the authorization server advertises a revocation endpoint; a failed revoke is logged and doesn't block the delete. For `anthropic`, the provider key is removed from Bifrost and affected VKs re-pinned. Response 204. Nothing to delete: 404 `no_credential`.

### `GET /grants`

```json
{
  "grants": [
    {
      "id": "6f1c…",
      "connector": "brave",
      "grantee": { "id": "0b9e…", "displayName": "Second Person" },
      "createdAt": "2026-11-30T12:00:00Z"
    },
    { "id": "a71d…", "connector": "pirate_weather", "grantee": "everyone", "createdAt": "…" }
  ],
  "principals": [{ "id": "0b9e…", "displayName": "Second Person" }]
}
```

- `grants`: only grants on the caller's own credentials. Grants made *to* the caller show up as `shared` in `/connectors`, not here.
- `principals`: every known principal except the caller, for the grantee picker. `displayName` may be `null` (shown as "Unnamed user"; set with the CLI, §7). Display names are sanitised (control and format characters stripped). The app shows each principal's display name with a short id suffix (the first 6 characters of the id), so a display name can't impersonate someone else.

### `POST /grants`

Request: `{ "connector": "brave", "grantee": "<principal id>" }`, or `"grantee": "everyone"` for a wildcard.

- Checks run in this order, and the first failure answers: 400 `invalid_body` (`connector` or `grantee` missing or not a string) → 404 `unknown_connector` → 409 `not_shareable` (not an API-key connector) → 404 `no_credential` (no own credential for the connector) → 400 `invalid_grantee` (grantee unknown or the caller) → 409 `grant_exists`.
- `anthropic`: affected VKs are re-pinned before responding.
- Response 201: the grant, in the `GET /grants` shape.

### `DELETE /grants/{grantId}`

Owner only. Not found or not the caller's: 404 `not_found` (no distinction, so grant ids can't be probed). `anthropic`: re-pin before responding. Response 204.

### `POST /connect/{connector}/start`

No body. Response 200:

```json
{ "authorizationUrl": "https://<authorization-server>/authorize?…" }
```

- Unknown connector id: 404 `unknown_connector`. Not `oauth_mcp`: 409 `wrong_auth_kind`. `unavailable` connector: 409 `connector_unavailable`. Discovery failed (protected-resource or authorization-server metadata unreachable or invalid): 502 `upstream_discovery_failed`.
- The URL carries `response_type=code`, `client_id` (§2, client metadata URL), `redirect_uri` (`com.mahasamuha.assistant.connect:/callback`, the app), the catalog's scopes, `state`, `code_challenge` (S256) and `resource` (the upstream MCP URL, RFC 8707).
- `state`: 32 random bytes, base64url. Accounts stores only its SHA-256 (§8, `OAuthPending`), bound to principal and connector, single-use, expiring after 10 minutes. Being a server-side lookup, it needs no signature.
- An existing connection for the connector stays in place until `finish` succeeds, then is replaced.

### `POST /connect/{connector}/finish`

The upstream authorization server redirects the browser to the app, `com.mahasamuha.assistant.connect:/callback?code=…&state=…&iss=…` (or `error` instead of `code`). The app posts those query values, unchanged, with the user's token:

```json
{ "state": "…", "code": "…", "iss": "https://<authorization-server>" }
```

`state` is required; `code`, `error` and `iss` are optional. Each present value must be a non-empty string of at most 2048 characters (`state` 256); anything else is 400 `invalid_body`. The gateway forwards it to accounts like any control route.

- Success: 200 `{ "status": "ok" }`. The connection is stored, replacing an existing one for the connector.
- Failure: the error envelope with one of `invalid_state` (400: unknown, used or expired, or started by another principal or for another connector; the state is marked used either way), `authorization_denied` (400: upstream `error`), `issuer_mismatch` (400), `token_exchange_failed` (502).
- The state must belong to the caller: a code caught by another app on the phone, or posted with someone else's token, can't be redeemed, and the PKCE verifier never leaves accounts.
- The app never logs `code` or `state`.

### `GET /oauth/client-metadata.json` (public)

The Client ID Metadata Document (CIMD) for Samu as an OAuth client to upstream MCP servers. The gateway builds it from `PUBLIC_BASE_URL`:

```json
{
  "client_id": "<PUBLIC_BASE_URL>/oauth/client-metadata.json",
  "client_name": "Samu",
  "redirect_uris": ["com.mahasamuha.assistant.connect:/callback"],
  "grant_types": ["authorization_code", "refresh_token"],
  "response_types": ["code"],
  "token_endpoint_auth_method": "none"
}
```

Served with `cache-control: public, max-age=3600`.

## 3. Internal routes (accounts)

Accounts listens only on private networks (`control`, `resolve`, `llm`, `db`; topology in `docs/phase4-implementation.md`). Every request carries `x-samu-service-token`, compared in constant time against `ACCOUNTS_GATEWAY_TOKEN` or `ACCOUNTS_MCP_TOKEN`. Each token is allowed only its own routes below; anything else is 404, the same as an unknown route.

Every gateway-caller route also requires the user's bearer token, verified with the same checks as the gateway (signature against the issuer's JWKS, `iss`, `aud` exact, `exp`). The verified `sub` is the principal; accounts upserts the principal row on every such request (§8). Failure: 401 `unauthorized`.

Display names come from OIDC userinfo, not from the access token. When a principal's `ProfileCheckedAt` is null or older than 24 h, accounts calls the identity provider's `userinfo_endpoint` (from the issuer's discovery document, cached) with the user's bearer token, in the background: the request that triggered it never waits. It keeps only `name` (other profile claims are discarded, never stored or logged), sets `ProfileCheckedAt` whether or not it succeeds, and logs a failure at warning level without the token. A name set with the CLI is overwritten only by a non-empty userinfo `name`.

### 3.0 Health

`GET /healthz` on accounts is unauthenticated and returns `{ "status": "ok", "version": "…", "db": "ok" | "unavailable" }`. It answers even when the database is down (`db: "unavailable"`).

### 3.1 Gateway token

| Method and path | Purpose |
|---|---|
| The control routes in §2 (`/connectors`, `/credentials/{connector}`, `/grants…`, `/connect/{connector}/start`, `/connect/{connector}/finish`) | Same paths, bodies and responses as §2 |
| `GET /internal/virtual-key` | `{ "virtualKey": "sk-bf-…" }`, or 403 `no_model_access` |
| `POST /internal/token-exchange` | User token required. Returns `{ "token", "expiresAt" }`: an internal token for the verified `sub` (§3.3) |

`GET /internal/virtual-key` resolves the `anthropic` connector for the principal (§4) and makes sure their VK exists, is active and is pinned to the resolved provider key, creating or re-pinning it if not. It is the only route that returns a VK value, and only the gateway can call it.

Finish reasons (logged by accounts with the principal and connector, never the values): `invalid_state`, `authorization_denied`, `token_exchange_failed`, `issuer_mismatch` (the authorization response's `iss` (RFC 9207) differs from the issuer recorded at start, or is missing when the server's metadata sets `authorization_response_iss_parameter_supported`).

### 3.2 MCP token

MCP calls carry the MCP service token and the internal token MCP received from the gateway (§3.3), never a user token. The principal is the internal token's `sub`.

| Method and path | Purpose |
|---|---|
| `POST /internal/resolve` | Credentials for this request's tools |
| `GET /internal/signing-keys` | Public keys for verifying internal tokens (§3.3). No internal token needed |
| `POST /internal/connections/{connector}/needs-reconnect` | The upstream rejected the principal's token; mark their connection. Response 204. Implemented in WP-7; until then accounts answers 404 `no_credential` |

`POST /internal/resolve` request:

```json
{ "connectors": ["brave"] }
```

`connectors` is optional. Omitted means every connector with `target: "mcp"` (§5). The MCP service passes the single connector it needs for a `tools/call`, omits the list for `tools/list` and `resources/read` (those resolve all), and doesn't call resolve at all for `initialize`, `ping` and `notifications/*`. `target: "llm"` connectors (`anthropic`) are never returned here, even when named.

Response 200. Connectors that don't resolve, or whose OAuth refresh failed, are left out:

```json
{
  "resolved": {
    "brave": {
      "credentialId": "c3d2…",
      "auth": "api_key",
      "fields": { "apiKey": "<secret>" }
    },
    "constellation": {
      "credentialId": "9a8b…",
      "auth": "oauth_mcp",
      "accessToken": "<secret>",
      "upstreamUrl": "<constellation-mcp-url>",
      "capability": {
        "id": "files",
        "title": "Files",
        "description": "Read the user's files and notes.",
        "load": "lazy"
      },
      "tools": {
        "list_directory": { "readOnlyHint": true },
        "read_file": { "readOnlyHint": true }
      }
    }
  }
}
```

- OAuth: an access token within 60 s of expiry is refreshed before returning, under the per-connection lock (§8). A refresh refused with `invalid_grant` marks the connection `needs_reconnect` and leaves it out. Any other failure (another OAuth error, a 429, a 5xx, a timeout) only leaves it out of this response; the next request tries again.
- `tools`: the catalog's allowlist. Upstream tools not in it are never exposed. `readOnlyHint` and `confirmation` come from the catalog and replace whatever the upstream says. `confirmation` is the read-back template (plan §4b): `{argument}` placeholders, filled on the phone from the actual arguments. No catalog entry sets one yet: Constellation is read-only (`docs/phase4-plan.md` §2), and the `_meta` key that carries a template to the phone is defined with the first remote action tool.
- `capability`: the connector's entry in the per-principal `capability://index`, in the manifest's shape (`capabilities/capabilities.json`). The MCP service fills in `tools` from the namespaced names.
- Accounts logs `{ event: "resolve", principalId, connector, credentialId }` per resolved connector, never a secret.

The MCP service holds nothing past the request. It caches nothing from this response except the upstream `tools/list` definitions (keyed by principal + connector, never tokens).

### 3.3 Internal token and signing keys

Accounts mints the internal token the MCP service uses; the gateway only obtains and passes it on.

- On each `/mcp` request the gateway calls `POST /internal/token-exchange` with the phone's token (verified by accounts like any user token). It caches the result per subject until 10 s before `expiresAt`, so most requests need no call. Accounts unreachable: 503 `accounts_unavailable`.
- The token: header `alg: EdDSA` (Ed25519), `kid`; claims `iss: "samu-accounts"`, `aud: "samu-internal"`, `sub` (the verified user subject), `iat`, `exp` = `iat` + 60 s, `jti` (random).
- Verifiers (accounts on the MCP caller's routes, and MCP) require: known `kid`; now within that key's window; `exp` ≤ the key's `expiresAt`; exact `iss` and `aud`; `alg` EdDSA only; 30 s clock tolerance as for user tokens.
- What each compromise gets: a gateway can obtain tokens only for people whose real tokens pass through it, as it already sees those tokens; an MCP container gets 60 s tokens that neither the public gateway nor accounts' gateway-caller routes accept.

Signing keys:

- Accounts generates an Ed25519 key pair in memory at startup and every 7 days; each key is valid 9 days from creation (`NotBefore` = creation, `ExpiresAt` = +9 d). The private key is never written to disk, logged or sent. Signing uses the newest key.
- Accounts stores each public half in `SigningKeys` (§8) when it creates it, so keys from before a restart still verify until they expire. Expired rows are deleted by the hourly cleanup.
- `GET /internal/signing-keys` (MCP token; no user or internal token): `{ "keys": [JWK with kid, plus notBefore and expiresAt as ISO 8601 strings] }` for keys whose window includes now. MCP caches it for 5 minutes and refetches once on an unknown `kid`.
- A restart creates a new key; earlier keys stay valid until they expire, which matters only for tokens minted in the last minute.

## 4. Virtual keys and the Anthropic credential

- Creating, re-pinning or deactivating a principal's VK runs under `pg_advisory_xact_lock` on the principal, so two concurrent first requests can't create two VKs.
- One Bifrost virtual key per principal, created on their first `GET /internal/virtual-key` that resolves `anthropic`, with the default budget (`DEFAULT_BUDGET_USD`, `DEFAULT_BUDGET_RESET`) and the model allowlist (`ALLOWED_MODELS`).
- The principal's own `anthropic` credential becomes a Bifrost provider key, and their VK's `key_ids` is pinned to it. A grantee's VK is pinned to the owner's provider key. Budget and spend stay on each person's own VK.
- **Re-pin is synchronous.** Setting or deleting an `anthropic` credential, and creating or revoking an `anthropic` grant, recomputes resolution for every affected principal (the owner, explicit grantees, and all principals for a wildcard) and updates their VKs before the route responds. A principal who no longer resolves has their VK deactivated in Bifrost (`is_active: false`), not deleted, so spend history stays. A deactivated VK fails at Bifrost, the gateway drops its cache entry (§2), and the next request gets 403 `no_model_access`.
- Bifrost admin calls (verified in V1, `docs/phase4-notes.md`): HTTP Basic with the admin user (`BIFROST_ADMIN_USER`, `BIFROST_ADMIN_PASSWORD`); provider keys `POST /api/providers/anthropic/keys` with id `anthropic-<credential id>`; VKs `POST /api/governance/virtual-keys` and `PUT /api/governance/virtual-keys/{id}` (`provider_configs[].key_ids`, `is_active`, `budgets`). Bifrost generates the VK value and returns it only on create; accounts stores it encrypted. Never use an empty `key_ids` for "no access": Bifrost answers 400, not 403.

## 5. Connector catalog

Lives in `accounts/src/catalog.ts`. A catalog change is a reviewed code change. The MCP service holds only a map from its built-in tools to connector ids:

| MCP tool | Connector |
|---|---|
| `web_search` | `brave` |
| `get_weather` | `pirate_weather` |
| `music_find` | `plex` |

Tool annotations: `music_find` is `openWorldHint: true` (Plex titles are server-supplied content). The phone doesn't offer `music_find` to the model; `play_music` calls it itself, so the annotation has no effect there. What counts on the phone: when the lookup finds nothing, `play_music` passes the server's suggestions to the model and marks the session as having read outside content (plan §2), so a later call confirms. A found title stays on the phone (the spoken report is built there).

Upstream tools are namespaced `<connector>__<tool>` (e.g. `constellation__read_file`).

```ts
type Connector = {
  id: string;
  name: string;
  /** Where the credential is used: by Bifrost (never returned by resolve) or by the MCP service. */
  target: "llm" | "mcp";
  auth:
    | { kind: "none" }
    | { kind: "api_key"; fields: Field[] }
    | {
        kind: "oauth_mcp";
        /** Env var holding the upstream MCP URL; the connector is `unavailable` when it is unset. */
        upstreamUrlEnv: string;
        scopes: string[];
        capability: { id: string; title: string; description: string; load: "eager" | "lazy" };
        tools: Record<string, { readOnlyHint: boolean; confirmation?: string }>;
      };
};
type Field = { name: string; label: string; secret: boolean; required: boolean };
```

Initial entries:

| id | name | target | auth | fields / notes |
|---|---|---|---|---|
| `anthropic` | Anthropic | `llm` | `api_key` | `apiKey` |
| `brave` | Brave Search | `mcp` | `api_key` | `apiKey` |
| `pirate_weather` | Pirate Weather | `mcp` | `api_key` | `apiKey` |
| `plex` | Plex | `mcp` | `api_key` | `token` (secret), `url`, `tlsName` (optional), `musicSection` (optional, default "Music") |
| `constellation` | Constellation | `mcp` | `oauth_mcp` | `upstreamUrlEnv: CONSTELLATION_MCP_URL`; tools and policies per `docs/phase4-plan.md` §5 |

## 6. Error reasons

| `reason` | Status | Where | Meaning |
|---|---|---|---|
| `unauthorized` | 401 | all bearer routes | Token missing, invalid or expired |
| `not_found` | 404 | all | Unlisted route, bad path parameter, or a grant that isn't the caller's |
| `rate_limited` | 429 | all limited routes | With `retry-after` |
| `payload_too_large` | 413 | all with bodies | |
| `invalid_body` | 400 | all with bodies | Not a JSON object |
| `no_model_access` | 403 | `/v1/responses`, `/internal/virtual-key` | No Anthropic credential resolves. Spoken: "You don't have access to the assistant's language model yet." |
| `unknown_connector` | 404 | credential and connect routes, `POST /grants` | |
| `invalid_fields` | 400 | `PUT /credentials` | |
| `wrong_auth_kind` | 409 | `PUT /credentials`, connect start | |
| `no_credential` | 404 | `DELETE /credentials`, `POST /grants` | |
| `not_shareable` | 409 | `POST /grants` | |
| `invalid_grantee` | 400 | `POST /grants` | |
| `grant_exists` | 409 | `POST /grants` | |
| `connector_unavailable` | 409 | connect start | |
| `invalid_state` | 400 | connect finish | Unknown, used, expired, or not the caller's |
| `authorization_denied` | 400 | connect finish | The person declined, or the upstream answered `error` |
| `issuer_mismatch` | 400 | connect finish | RFC 9207 `iss` check failed |
| `token_exchange_failed` | 502 | connect finish | The upstream token endpoint refused or failed |
| `upstream_discovery_failed` | 502 | connect start | |
| `accounts_unavailable` | 503 | gateway, routes that call accounts | |
| `identity_provider_unavailable` | 503 | all bearer routes | Today's 503 when the JWKS can't be fetched, now with a reason |
| `upstream_unavailable` | 502 | gateway | Bifrost or the MCP service unreachable |
| `upstream_rejected` | 502 | gateway | Bifrost or MCP answered 401/403 to the credentials the gateway attached; on `/v1/responses` it also drops the cached virtual key |
| `bifrost_unavailable` | 502 | accounts (internal) | The Bifrost admin API failed. This is what accounts answers the gateway; the gateway reports any accounts failure, this one included, to the phone as 503 `accounts_unavailable` |
| `internal_error` | 500 | all | Unexpected error, logged with a request id |

The existing gateway errors gain a `reason` in WP-2; their `code` and `message` don't change, so the app keeps working unchanged until WP-5.

## 7. CLI (accounts container)

In the container: `docker compose exec [-it] accounts node dist/cli/<name>.js …` (`seedOwner`, `principalName`, `principalList`); the image has no pnpm. In a checkout, `pnpm run <script> -- …`. Inputs come from env or a prompt, never from arguments that land in shell history, and are never logged.

- `seed:owner -- --sub <sub>`: creates the owner principal; imports `SEED_ANTHROPIC_API_KEY` as their `anthropic` credential with a new Bifrost provider key holding the literal value (`anthropic-<credential id>`; the config-defined key is an `env.` reference and must not be adopted), and adopts the existing VK (`SEED_BIFROST_VIRTUAL_KEY_ID`, `SEED_BIFROST_VIRTUAL_KEY`), budget and spend included, re-pinned to the new provider key. In WP-3 it also imports `SEED_BRAVE_API_KEY`, `SEED_PIRATE_WEATHER_API_KEY` and `SEED_PLEX_*`. Idempotent: rerunning reuses the existing provider key and only re-pins the virtual key; it doesn't duplicate rows. `--only connectors` skips the Anthropic values and imports just the other connectors, for a rerun after the first seed. `keys:reencrypt` (`node dist/cli/reencrypt.js`) moves every sealed value to the current master key and deletes pending OAuth flows still on an old key. Changing the key's value is `PUT /credentials/anthropic` (WP-3).
- `principal:name -- --id <principal id> --name <display name>`: sets a display name, for when userinfo has none.
- `principal:list`: ids, display names, last seen. No subjects.

## 8. Database schema (Postgres, Drizzle)

Identifiers are quoted PascalCase. Timestamps are `timestamp` (without time zone) holding UTC, defaulting to `now() AT TIME ZONE 'UTC'`. Migrations are generated by drizzle-kit, committed, and applied at startup.

API keys and OAuth connections are separate tables, and `Grants` references only `ApiKeyCredentials`. That is what "no grant path for OAuth" (plan §2) means in the schema.

**`Principals`**
| Column | Type | Notes |
|---|---|---|
| `Id` | `uuid` PK | `gen_random_uuid()` |
| `Subject` | `text` unique, not null | Identity provider `sub` |
| `DisplayName` | `text` null | The `name` claim from the identity provider's userinfo endpoint (the app requests `profile`); else set with the CLI |
| `ProfileCheckedAt` | `timestamp` null | Last userinfo attempt; refreshed when null or older than 24 h |
| `CreatedAt`, `LastSeenAt` | `timestamp` not null | |

**`ApiKeyCredentials`**
| Column | Type | Notes |
|---|---|---|
| `Id` | `uuid` PK | |
| `OwnerId` | `uuid` FK → `Principals`, `ON DELETE CASCADE` | |
| `ConnectorId` | `text` not null | Unique with `OwnerId` |
| `Ciphertext`, `Nonce` | `bytea` not null | Encrypted JSON of the fields |
| `KeyVersion` | `integer` not null | |
| `BifrostProviderKeyId` | `text` null | `anthropic` only |
| `CreatedAt`, `UpdatedAt` | `timestamp` not null | |

**`Grants`**
| Column | Type | Notes |
|---|---|---|
| `Id` | `uuid` PK | |
| `CredentialId` | `uuid` FK → `ApiKeyCredentials`, `ON DELETE CASCADE` | |
| `GranteeId` | `uuid` FK → `Principals` null, `ON DELETE CASCADE` | `NULL` = everyone |
| `CreatedAt` | `timestamp` not null | |

Unique `("CredentialId", "GranteeId") NULLS NOT DISTINCT`. Several grants resolving for one connector: an explicit grant beats a wildcard; within a kind, the oldest wins.

**`OAuthConnections`**
| Column | Type | Notes |
|---|---|---|
| `Id` | `uuid` PK | |
| `OwnerId` | `uuid` FK → `Principals`, `ON DELETE CASCADE` | |
| `ConnectorId` | `text` not null | Unique with `OwnerId` |
| `Ciphertext`, `Nonce`, `KeyVersion` | | Encrypted JSON: access token, refresh token, granted scope |
| `Issuer`, `TokenEndpoint`, `Resource`, `ClientId` | `text` not null | Not secret; needed for refresh (`Issuer` added 2026-12-02, WP-6) |
| `RevocationEndpoint` | `text` null | |
| `AccessTokenExpiresAt` | `timestamp` null | |
| `Status` | `text` not null | `active` or `needs_reconnect` |
| `CreatedAt`, `UpdatedAt` | `timestamp` not null | |

Refresh, delete and reconnect (`finish`) each run inside a transaction holding `pg_advisory_xact_lock` on a hash of the principal and connector (as a 64-bit integer; the pair rather than the row id, because a first connection has no row to lock yet). Refresh re-reads the row after taking the lock: another request may have refreshed it already, or the connection may have been replaced or deleted. A refresh updates the tokens but not `UpdatedAt`, which means when the connection was set.

**`OAuthPending`**
| Column | Type | Notes |
|---|---|---|
| `StateHash` | `bytea` PK | SHA-256 of `state` |
| `PrincipalId` | `uuid` FK → `Principals`, `ON DELETE CASCADE` | |
| `ConnectorId` | `text` not null | |
| `VerifierCiphertext`, `Nonce`, `KeyVersion` | | PKCE verifier |
| `Issuer`, `TokenEndpoint`, `Resource`, `RevocationEndpoint` | `text` | From discovery at start; `Issuer` is the authorization server's `issuer`, checked against the authorization response's `iss` and needed again for refresh |
| `IssRequired` | `boolean` not null | The server's `authorization_response_iss_parameter_supported` at start (RFC 9207); when true, an authorization response without `iss` fails with `issuer_mismatch` |
| `ExpiresAt` | `timestamp` not null | +10 minutes |
| `UsedAt` | `timestamp` null | Set on first use, success or not |

Expired rows are deleted on startup and hourly.

**`SigningKeys`** (public keys only)
| Column | Type | Notes |
|---|---|---|
| `Kid` | `text` PK | Written by accounts when it creates a signing key |
| `PublicJwk` | `jsonb` not null | Ed25519 public key (`kty: OKP`, `crv: Ed25519`, `x`) |
| `NotBefore`, `ExpiresAt` | `timestamp` not null | Window ≤ 9 days |
| `CreatedAt` | `timestamp` not null | |

**`VirtualKeys`**
| Column | Type | Notes |
|---|---|---|
| `PrincipalId` | `uuid` PK, FK → `Principals` | |
| `BifrostVirtualKeyId` | `text` not null | |
| `Ciphertext`, `Nonce`, `KeyVersion` | | The VK value |
| `PinnedProviderKeyId` | `text` null | `NULL` while deactivated |
| `CreatedAt`, `UpdatedAt` | `timestamp` not null | |

### Encryption

AES-256-GCM with a random 96-bit nonce. The associated data is `<table>|<row owner principal id>|<connector id or "">`, so a ciphertext copied to another row, or another table, fails to decrypt. `ACCOUNTS_MASTER_KEY` holds the current key (base64, 32 bytes) and `ACCOUNTS_MASTER_KEY_VERSION` its version. Rotation: start with the new key and version (the old version + 1) plus the old key as `ACCOUNTS_MASTER_KEY_PREVIOUS`, whose version is taken to be the current one minus 1; a CLI command (`keys:reencrypt`, §7) re-encrypts the remaining rows, after which the old key is removed.

## 9. Configuration

Placeholders go in `deploy/*.env.example`; real values stay in `deploy/local/`.

**Gateway** (added): `ACCOUNTS_URL`, `ACCOUNTS_GATEWAY_TOKEN`, `PUBLIC_BASE_URL` (WP-6; the client metadata URL is built from it), `RATE_LIMIT_WRITE_PER_MINUTE`, `RATE_LIMIT_WRITE_BURST`, `LOG_BODY_SUBJECTS` (subjects whose bodies may be logged, comma-separated; unset logs none, debug mode included). Removed in WP-2: `UPSTREAM_VIRTUAL_KEY`.

**Accounts**: `PORT`, `DATABASE_HOST`, `DATABASE_PORT` (default 5432), `DATABASE_USER`, `DATABASE_NAME`, `DATABASE_PASSWORD_FILE` (a compose secret shared with Postgres, read per connection), `ACCOUNTS_MASTER_KEY`, `ACCOUNTS_MASTER_KEY_VERSION`, `ACCOUNTS_MASTER_KEY_PREVIOUS` (rotation only), `ACCOUNTS_GATEWAY_TOKEN`, `ACCOUNTS_MCP_TOKEN`, `ISSUER_URL`, `JWKS_URL` (optional), `AUDIENCE`, `PUBLIC_BASE_URL`, `BIFROST_ADMIN_URL`, `BIFROST_ADMIN_USER`, `BIFROST_ADMIN_PASSWORD` (from `local/bifrost-admin.env`, an env file shared with Bifrost, whose `auth_config` reads it as `env.BIFROST_ADMIN_PASSWORD`; Bifrost can't read a secret file), `DEFAULT_BUDGET_USD`, `DEFAULT_BUDGET_RESET`, `ALLOWED_MODELS`, `DATABASE_POOL_MAX` (optional, default 10), `CONSTELLATION_MCP_URL` (optional), plus the `SEED_*` values while seeding.

`PUBLIC_BASE_URL` and `CONSTELLATION_MCP_URL` must be https. Accounts already requires `PUBLIC_BASE_URL` at startup (any https placeholder works until WP-6 uses it).

**MCP** (added): `ACCOUNTS_URL`, `ACCOUNTS_MCP_TOKEN`. No identity-provider settings: MCP verifies only internal tokens. Removed after the WP-3 import is verified: `BRAVE_API_KEY`, `PIRATE_WEATHER_API_KEY`, `PLEX_*`.
