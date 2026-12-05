# Phase 4 implementation plan: principals, credentials, connectors

Status: WP-K done 2026-11-30 (this file, `docs/phase4-plan.md`, `docs/phase4-api.md`, `docs/plan.md`, `CLAUDE.md`); WP-1, WP-2, V1 and V2 done 2026-11-30 (commits 4a11921, 2ec0077, 3acf092, a066585). The review-fix round (hardening, a Bifrost filter proxy, a shared server package) and WP-3 are done 2026-11-30 (commit 35df508; checked end to end on a scratch stack). WP-4 and WP-5 are done: built 2026-11-30 (commits 2230318, 8dcfa5a), deployed with WP-2 and WP-3 on the home server and checked on the Pixel 8 2026-12-01 (`docs/phase4-notes.md`); the second-person checks wait for a second person. WP-6 and WP-8 were planned together and built 2026-12-02, then checked on the workstation dev stack with the 6a (`docs/phase4-notes.md`): Constellation goes in read-only, the read-back templates leave phase 4, and the authorization server redirects straight to the app (`docs/phase4-plan.md` §2). Deployed on the home server and checked on the Pixel 8 with the first Play build 2026-12-04 (`docs/phase4-notes.md`). 2026-12-05: Constellation became find-and-summarize with a summarizer service (`docs/phase4-plan.md` §2); WP-S (the summarizer) was built 2026-12-05 and merged, not yet deployed; WP-7 (the files tools and the Constellation client) was built 2026-12-05 on `feat/phase4-wp7-files-tools`, not yet deployed or checked on the device. Drafted 2026-10-31. Builds on phase 3.5 (`docs/phase3.5-plan.md`): MCP `buildServer(principal)` builds a per-principal `capability://index`; upstream connector capabilities (Constellation) come from the accounts catalog; the MCP server's stale-while-revalidate cache of upstream `tools/list` is keyed by principal + connector (definitions only, never tokens).

## Context

`docs/phase4-plan.md` (drafted 2026-10-31) designs multi-person support: per-person identity, write-only stored credentials, grants for API keys, OAuth connectors, starting with Constellation. WP-K, WP-1 and WP-2 are built (see the status line). This plan splits it into work packages that Sonnet implementors can each pick up cold, in dependency order, and records where the design needs adjusting first. Every WP codes against `docs/phase4-api.md`; if a WP needs the contract changed, change that file first, in the same PR.

Decisions taken in this planning round:
- **Drizzle** for the accounts service (resolves §9 ORM question).
- **Full per-principal Anthropic keys**: own key → Bifrost provider key pinned to the person's VK; granted key → VK pinned to the owner's provider key.
- **No Bifrost MCP-gateway spike.** Build our own (rollout step 0 dropped; record why in `docs/phase4-notes.md`).

## Review: changes to make to phase4-plan.md before building

These come from reading the current gateway/MCP/app code against the plan. All ten were folded into `docs/phase4-plan.md` and `docs/phase4-api.md` at kickoff (2026-11-30); kept here as the record of why.

1. **Forward the JWT, drop `X-Samu-Principal`.** The MCP container reads untrusted content and will now be able to reach accounts. Make re-verification mandatory, not "recommended": the gateway forwards the phone's bearer to MCP and accounts; each verifies it (copy of `gateway/src/auth.ts`'s `TokenVerifier`). Principal = verified `sub`. No trusted-header path to strip or spoof. Plus a per-caller service token (`ACCOUNTS_GATEWAY_TOKEN`, `ACCOUNTS_MCP_TOKEN`): the MCP token is allowed only the internal resolve endpoint; the gateway token only control-plane and VK lookup.
2. *(Superseded 2026-12-02: the authorization server now redirects to the app, `docs/phase4-api.md` §2.)* **The gateway issues the callback redirect itself.** `forward()` (`gateway/src/proxy.ts`) passes only `content-type` from upstream, which is a non-negotiable. So `GET /connect/callback` is handled in the gateway: it calls accounts (JSON in, JSON out), then sends a 302 to a fixed app URI from its own config. No `location` from upstream, no redirect parameter.
3. **Distinct app redirect scheme.** AppAuth's `appAuthRedirectScheme` placeholder (`app/build.gradle.kts`, `manifestPlaceholders`) registers `com.mahasamuha.assistant:` for any path, so a post-connect redirect on that scheme would land in AppAuth's receiver. Use `com.mahasamuha.assistant.connect:` (custom scheme; `/callback` since 2026-12-02; no App Links, which would need another public route for `assetlinks.json`). Resolves §9.
4. **Anthropic resolution happens at provisioning time, not per call.** Bifrost pins a VK to `key_ids` (already done in `deploy/bifrost/config.example.json`). Setting/deleting an own key or creating/revoking a grant must re-point the affected VKs' `key_ids` synchronously, so "revocation takes effect on the next request" still holds for the LLM.
5. **Catalog lives in accounts only.** MCP stays catalog-free except a map of its built-in tools → connector id. Accounts' resolve response carries, for `oauth_mcp` connectors, the upstream URL, access token, tool allowlist, and per-tool `readOnlyHint` + confirmation template.
6. **Route table gaps.** `GET /grants` also returns the known principals (id + display name) for the grantee picker; no separate `/principals` route. Callback and CIMD doc are the only public additions.
7. **Session-start latency.** `RemoteTools` gives `tools/list` 4 s (`app/.../remote/RemoteTools.kt`). Upstream fan-out (resolve + upstream initialize + tools/list, maybe a token refresh) gets a per-upstream timeout (~2 s); a slow upstream's tools are left out of that session, not the whole list.
8. **Phone-side read-back templates aren't built yet** (plan §4b, "build with the first one"). Constellation writes were to be the first; since 2026-12-02 Constellation is read-only (`docs/phase4-plan.md` §2), so there is no remote action tool in phase 4 and the `_meta` preprocessor waits for one.
9. **Display name.** Authentik's subject mode is hashed (`docs/authentik-setup.md`); whether the access token carries `name`/`preferred_username` is unverified (V2). Fallback: an accounts CLI command to set a principal's display name.
10. `docs/plan.md` §6 text said service keys "can stay shared in `deploy/.env`"; phase4-plan supersedes that (all keys become credentials). Reconcile in WP-K.

## Target topology

```
networks:  llm-edge = gateway, bifrost-filter           (the gateway's only path to Bifrost)
           llm      = bifrost, bifrost-filter, accounts (accounts uses Bifrost admin API; the gateway is not on it)
           tools    = gateway, mcp
           control  = gateway, accounts
           resolve  = mcp, accounts                     (MCP can reach accounts, never Bifrost)
           summarize = mcp, summarizer                  (MCP calls the summarizer; internal; added 2026-12-05)
           summarizer-accounts = summarizer, accounts   (the summarizer's key lookups; internal)
           summarize-llm = summarizer, bifrost-filter   (the summarizer's only path to Bifrost; internal)
           db       = accounts, postgres
```

`bifrost-filter` is a pinned unprivileged nginx that forwards only `POST /v1/responses` to Bifrost and answers 404 to everything else, so a compromised gateway can't reach Bifrost's admin API.

Accounts is not on `tools`; MCP is not on `llm`, `db`, `summarizer-accounts` or `summarize-llm`; the summarizer is not on `llm`, `llm-edge`, `tools`, `control` or `resolve`, so it can't reach MCP's port (MCP accepts any valid internal token, so a summarizer that could would be able to replay the token it receives). Each summarizer network has one peer and is `internal: true`: the summarizer has no outbound access.

## Verification tasks (before the dependent WP)

- **V1 — Bifrost admin API on the deployed version** — done 2026-11-30, results and WP-2 consequences in `docs/phase4-notes.md` (v2.3.1 in `deploy/compose.yaml` at kickoff; blocks WP-2). On the workstation dev stack (`compose.build.yaml`), confirm: create an Anthropic provider key via API; create a VK with chosen `value`, `provider_configs[].key_ids`, `allowed_models`, budget; update a VK's `key_ids`; read VK spend. Also whether API-made changes survive restart when `config.json` is mounted read-only (config store in `bifrost-data`), and whether config-file entries get re-applied over them. Record in `docs/phase4-notes.md`. If VK `value` can't be chosen, accounts stores the generated one.
- **V3 — Asterism's OAuth metadata** — done 2026-12-02 (`docs/phase4-notes.md`), except token lifetime and rotation, which come from the first connect, and reachability from the home server. Fetch the Constellation MCP URL's protected-resource metadata (RFC 9728) and the authorization server metadata it names (RFC 8414). Record: `resource` as served (must equal the MCP URL), `scopes_supported` (is there a read-only scope?), `code_challenge_methods_supported` includes `S256`, CIMD support (`client_id_metadata_document_supported`), `authorization_response_iss_parameter_supported`, `revocation_endpoint`, and from a first real connect: access-token lifetime and whether refresh tokens rotate. Also whether the home server reaches its own public hostname (Asterism fetches the CIMD from the gateway; accounts calls Asterism). Fills the catalog's `scopes`. Record in `docs/phase4-notes.md`, without hosts.
- **V2 — token claims** — done 2026-11-30: no name claim; display names come from userinfo (`docs/phase4-notes.md`). Decode an access token from the phone; note whether `name`/`preferred_username` is present. Record in phase4-notes.

## Work packages

Each WP is one Sonnet task, one branch and PR, conventional-prefix commits, typecheck, lint and tests clean. Follow CLAUDE.md: no infra specifics in tracked files, placeholders in `*.example`, unit tests for new and changed logic (no device needed; `docs/testing.md`), comment density like the surrounding code.

### WP-K — Kickoff docs (me, not Sonnet) — done 2026-11-30
- Apply review items 1–10 to `docs/phase4-plan.md`.
- `docs/plan.md`: decisions rows, §4 architecture, route allowlist, §5 renumbering (screen context → 5, gaps → 6), risks.
- `CLAUDE.md`: current phase, "one user", gateway state line, route allowlist, env list, repo layout (`accounts/`).
- New `docs/phase4-api.md`: the contract every WP codes against — public routes, internal accounts routes, JSON shapes, error codes, DB schema. Server and app WPs can then run in parallel.

### WP-1 — Accounts scaffold (after WP-K) — done 2026-11-30
- `accounts/`: pnpm, TS strict ESM, Node ≥24, same `package.json`/`tsconfig`/`Dockerfile`/`.dockerignore` shape as `gateway/`. Deps: `drizzle-orm`, `pg`, `jose`; dev: `drizzle-kit`, `@types/pg`.
- `src/config.ts` modeled on `gateway/src/config.ts` (same `required`/`url`/`duration` helpers). Env per `docs/phase4-api.md` §9.
- `src/auth.ts`: caller check by service token (constant-time compare); the user-token `TokenVerifier` comes from `server-kit/` (shared with the gateway; it was a copy before the shared package).
- `src/crypto.ts`: AES-256-GCM, random 96-bit nonce, AAD and key versions per `docs/phase4-api.md` §8.
- `src/db/schema.ts` (Drizzle): the tables in `docs/phase4-api.md` §8 (API keys and OAuth connections in separate tables; grants reference API keys only). Migrations generated by drizzle-kit, committed, applied at startup.
- `node:http` server like gateway `index.ts`: `HttpError` boundary, JSON logging, `/healthz`.
- `deploy/compose.yaml`: `accounts` + `postgres` (pinned tag, volume `accounts-db`), networks per topology, same hardening (`read_only`, `cap_drop`, `no-new-privileges`). `deploy/accounts.env.example`, README rows + backup note.
- `.github/workflows/images.yml`: add `accounts` to the matrix (`mahasamuha/samu-accounts`) with smoke env; healthz must not need the DB to be up (report db status separately or lazily connect).

### WP-2 — Principals + per-principal virtual keys (after WP-1, V1) — done 2026-11-30
- Accounts: principal upsert on every verified request; display name from userinfo in the background (`docs/phase4-api.md` §3). `src/bifrost.ts` admin client (shapes from V1). `src/catalog.ts` with the five entries from phase4-plan §5 (fields per `api_key` connector, e.g. Plex: `token`, `url`, `tlsName`, `musicSection`).
- Internal `GET /internal/virtual-key` (gateway token + user JWT): resolve the `anthropic` credential (own → grant → wildcard), ensure the VK exists and is pinned to that provider key with the default budget, return the VK value. None → 403 `no_model_access`.
- Seed CLI (`pnpm run seed:owner -- --sub <sub>`): creates the owner principal, imports the current Anthropic key as their credential and provider key, adopts the existing VK and budget. Run inside the container; values from env once, never logged.
- Gateway (`gateway/src/index.ts`, `config.ts`, `proxy.ts`): `/v1/responses` looks up VK via accounts with a 60 s in-memory cache keyed by sub, dropped on an upstream 401/403; no VK → 403 with `reason: "no_model_access"` (`docs/phase4-api.md` §1, §6). Add `reason` to the existing errors. Remove `UPSTREAM_VIRTUAL_KEY` (config, `gateway.env.example`, workflow smoke env). Add `ACCOUNTS_URL`, `ACCOUNTS_GATEWAY_TOKEN`.
- Gateway body log and debug toggle: only for subjects in `LOG_BODY_SUBJECTS` (comma-separated; unset logs no bodies). Before the second person signs in.

### WP-3 — API-key credentials (after WP-2) — done 2026-11-30
- Accounts: `PUT /credentials/{connector}` (validate fields against catalog; encrypt; for `anthropic` also create/replace the Bifrost provider key and re-pin the owner's VK), `DELETE /credentials/{connector}`, `GET /connectors` (status per principal: `own`, `shared` + owner name, `available`, `needs_reconnect`, `unavailable`). Write-only: no route returns a secret. Log principal/connector/action only.
- Internal token (`docs/phase4-api.md` §3.3): accounts generates Ed25519 keys in memory, rotates weekly (9-day validity), stores public keys (`SigningKeys`), mints via `POST /internal/token-exchange`, serves `GET /internal/signing-keys`, and verifies internal tokens on MCP routes; the gateway exchanges and caches per subject; MCP verifies internal tokens only (no user-token verifier copy in MCP).
- Internal `POST /internal/resolve` (MCP token + internal token): request and response shapes per `docs/phase4-api.md` §3.2. Logs credential ID + principal per resolution.
- Gateway: generalize `ROUTES` from POST-only to method + path pattern (use `matchRoute` and `pathname` from `server-kit/`, which match on the raw target); add the control routes forwarding to accounts with the user bearer and gateway token through `AccountsClient` (`gateway/src/accountsClient.ts`, also the home of the token exchange call); `forward()` takes a method; a second, stricter `RateLimiter` for credential/grant writes. Still 404 for anything unlisted.
- MCP (`mcp/src/index.ts`, `config.ts`): verify the gateway's internal token (`docs/phase4-api.md` §3.3; add `jose`; the user-token `TokenVerifier` in `server-kit/` is not used here, only its error, config and HTTP helpers), `buildServer(principal)` calls resolve once per request and registers only tools whose connector resolved; `brave.ts`/`weather.ts`/`plex.ts` take the key/fields as a parameter instead of reading `config`. Gateway's `/mcp` route sends an internal token from accounts instead of the phone's.
- Migration: `seed:owner` extension imports `BRAVE_API_KEY`, `PIRATE_WEATHER_API_KEY`, `PLEX_*` from env. Removing them from compose/`.env.example`/README is a **separate follow-up commit** after the deployed import is verified.
- `keys:reencrypt` CLI: re-encrypts rows from the previous master key to the current one (`docs/phase4-api.md` §8). Small; needed before the first master-key rotation.

As built: the env-key removal from compose, `.env.example` and the README went in with WP-3 (one deploy, no intermediate state); the seed has `--only connectors` for the rerun; the gateway answers any accounts 5xx, 401 or 403 on control routes as 503 `accounts_unavailable` (so accounts' 502 `bifrost_unavailable` reaches the phone as 503); MCP answers 503 `accounts_unavailable` when it can't resolve rather than an empty tool list. Bifrost findings: `docs/phase4-notes.md`, "V1 follow-up 2".

### WP-4 — Grants (after WP-3) — done 2026-12-01
- Accounts: `POST /grants` (owner + `api_key` credential only; schema has no FK path to OAuth rows), `DELETE /grants/{id}`, `GET /grants` (own grants + known principals). Wildcard grantee. Anthropic grants trigger VK re-pin (review item 4). Resolution order per phase4-plan §3 in one function used by both resolve and VK lookup.

As built: a Bifrost failure while re-pinning an `anthropic` grant leaves the grant change in place and answers 502 (503 at the phone), as credential writes do; the grantee's VK is corrected on their next lookup. A retry then gets 409 `grant_exists` or 404. The grant id is validated as a UUID at the gateway, so a malformed id never reaches accounts.

### WP-5 — App: connections + grants screens (after WP-K contract; finishes after WP-4 deploy) — done 2026-12-01
- New `app/.../accounts/AccountsClient.kt` (HttpURLConnection + `org.json`, like `remote/McpClient.kt`; bearer from `AuthManager.freshAccessToken()`, gateway from the `AssistantApp.gateways` function, as `McpClient` does).
- `AuthManager`: request `profile` alongside `openid offline_access` (V2); each person signs in again once.
- `ConnectionsScreen.kt` composable reached from `MainActivity`'s setup screen: row per connector with status; write-only paste fields (multi-field for Plex); "shared by <name>" + act-as-owner warning; grant screen with principal picker, the warning inside the confirm dialog.
- `llm/GatewayChatClient.kt` `errorFor`: 403 → new `ChatException.NoModelAccess`, spoken as "You don't have access to the assistant's language model yet."

### WP-6 — OAuth connect flow (after WP-3, V3)
Sonnet implementor. Uses `oauth4webapi` (decision 2026-12-02, `docs/phase4-plan.md` §2), pinned exactly like the other dependencies.
- Accounts, discovery: `resourceDiscoveryRequest` on the upstream URL (path-inserted well-known URL; V3 found the root one answers 401), then `discoveryRequest` on its first `authorization_servers` entry. Required, else 502 `upstream_discovery_failed`: protected-resource metadata present (no fallback to the MCP URL's origin), its `resource` equal to the upstream URL, the authorization server's `issuer` equal to the URL it was discovered from, `S256` supported. Every discovered URL is https; fetches don't follow redirects, time out after 5 s and cap the body. Accounts shares the `llm` network with Bifrost's admin API, so a discovered URL must never reach a plaintext internal service.
- Accounts, `POST /connect/{connector}/start`: catalog scopes (V3: `relay`, `offline_access`; never `admin` or `register`), `state` and PKCE per `docs/phase4-api.md` §2, `resource` (RFC 8707); `OAuthPending` row with `Issuer`, endpoints and the sealed verifier.
- Accounts, `POST /connect/{connector}/finish` (user token; replaced the public callback 2026-12-02, `docs/phase4-api.md` §2): claim the state in one statement (`UPDATE … SET "UsedAt" = … WHERE "StateHash" = $1 AND "UsedAt" IS NULL AND "ExpiresAt" > … RETURNING …`); then `validateAuthResponse` (RFC 9207 `iss`), code exchange with `None()` client auth and the `resource`, upsert `OAuthConnections` (replacing an existing one; best-effort revoke of the replaced refresh token). Reasons per §3.1.
- Accounts, refresh and resolve: `resolve` returns `oauth_mcp` entries (§3.2). Within 60 s of expiry, refresh in a transaction holding `pg_advisory_xact_lock` on the connection id, re-reading the row after the lock. Only `invalid_grant` marks `needs_reconnect` (narrowed 2026-12-02 after review); any other failure leaves the connector out of that response only.
- Accounts, `GET /connectors`: `own`, `needs_reconnect` and `updatedAt` for OAuth connectors. `DELETE /credentials/{connector}` for OAuth: revoke (RFC 7009, best-effort, logged), then delete.
- Accounts, schema: `Issuer` on `OAuthPending` and `OAuthConnections` (§8); drizzle migration. Catalog: Constellation read tools only (`docs/phase4-plan.md` §5).
- Gateway: `POST /connect/{connector}/start` and `POST /connect/{connector}/finish` (standard + write, forwarded like the other control routes). Public `GET /oauth/client-metadata.json` built from `PUBLIC_BASE_URL`, with the app's scheme as its only redirect URI. (The first build's public `GET /connect/callback` and `APP_CONNECT_REDIRECT` were removed 2026-12-02.)
- Docs when it ships: the allowlists in `docs/plan.md` §2 and `CLAUDE.md`; `deploy/*.env.example` (`CONSTELLATION_MCP_URL`, `PUBLIC_BASE_URL`).
- Tests (mocked fetch and store): each discovery rejection; state replay, expiry and wrong connector; issuer mismatch; two concurrent resolves → one refresh; `invalid_grant` vs timeout on refresh; `finish` state binding (another principal's or connector's state is `invalid_state`) and the old public `/connect/callback` answering 404; CIMD document shape.

### WP-S — Summarizer service (after WP-6; added 2026-12-05)
Sonnet implementor. Contract: `docs/phase4-api.md` §3.3 (token margin), §3.4, §3a, §9.
- `summarizer/`: pnpm, TS strict ESM, Node ≥24, same shape as `mcp/` (`package.json`, `tsconfig`, `Dockerfile`, `Dockerfile.dockerignore`), linking `server-kit/`. `node:http`, `GET /healthz`, `POST /summarize`.
- Auth: service token (constant time) plus the internal token, verified with `InternalTokenVerifier` and `RemoteKeySource` from `server-kit/`, as in `mcp/src/index.ts`.
- Virtual key: `GET /internal/summarizer/virtual-key` at accounts, 60 s cache per subject, dropped on a Bifrost 401/403; `no_model_access` passes through as 403.
- Model call: `POST /v1/responses` on `UPSTREAM_URL` (the filter) with `Bearer <vk>`; fixed system prompt, documents as quoted data, JSON output `{ summaries: [{ id, summary }] }`, output token cap, 20 s timeout. Input limits checked before anything else.
- Accounts: a third caller `summarizer` (`ACCOUNTS_SUMMARIZER_TOKEN`) in `accounts/src/auth.ts` allowed only `GET /internal/summarizer/virtual-key` and `GET /internal/signing-keys`; the route verifies the internal token and reuses the VK lookup of `GET /internal/virtual-key`.
- Gateway: internal-token cache margin 10 s → 45 s (`gateway/src/internalToken.ts`).
- Deploy: `summarizer` service in `deploy/compose.yaml` (networks `summarize`, `summarizer-accounts`, `summarize-llm`; MCP joins `summarize`, accounts `summarizer-accounts`, the filter `summarize-llm`; all three internal), same hardening; `deploy/summarizer.env.example`; MCP and accounts env examples gain their new variables; README rows. `.github/workflows/images.yml`: `mahasamuha/samu-summarizer` with smoke env.
- Docs when it ships: `docs/plan.md` §4 and decisions, `CLAUDE.md` repo layout and architecture paragraph.
- Tests (mocked fetch): token and service-token rejection; input limits (count, bytes, question length) before any accounts or Bifrost call; VK cache and drop on 401/403; `no_model_access`; unparseable model output → 502; logs never contain question, labels, text or summaries; the accounts route per caller (gateway and MCP tokens get 404).

### WP-7 — MCP files tools + Constellation client (after WP-S; rewritten 2026-12-05)
Sonnet implementor. Contract: `docs/phase4-api.md` §3.2 (resolve entries, needs-reconnect), §5 (files tools), §9.
- MCP, resolve: parse `oauth_mcp` entries (`accessToken`, `upstreamUrl` https only, `tools` allowlist) alongside API keys; `TOOL_CONNECTORS` gains `files_search` and `files_summarize` → `constellation`.
- MCP, upstream client: SDK `Client` + `StreamableHTTPClientTransport` with the bearer, no `authProvider` (a 401 surfaces as `StreamableHTTPError` code 401; test it on the pinned SDK). One client per request, closed at the end, `ms` logged per call. A custom `fetch` aborts any response body over the ceiling in §5. Only allowlisted upstream tools are called.
- MCP, `files_search` and `files_summarize` per `docs/phase4-api.md` §5: fan-out across shares, first-N joining, line and result caps, the byte cut on a UTF-8 boundary, summarizer call, `{ share, path }` links. Always send `limit` and `max_bytes` upstream; verify against the current Constellation that unknown arguments are ignored (if not, send them only behind a config flag and say so in the PR).
- MCP, settings: `FILES_MAX_RESULTS`, `FILES_MAX_DOCUMENTS`, `FILES_MAX_DOCUMENT_BYTES`, `SUMMARIZER_URL`, `SUMMARIZER_MCP_TOKEN` in `mcp/src/config.ts`.
- MCP, upstream 401: `POST /internal/connections/constellation/needs-reconnect`, tool returns the reconnect message. Other upstream failures: a generic `isError` message, status logged, upstream error text not forwarded. Summarizer failure: `isError`, never the file text.
- Accounts: implement needs-reconnect (forced refresh under the lock, `docs/phase4-api.md` §3.2). Catalog: Constellation's allowlist becomes `list_shares`, `find_files`, `grep_files`, `file_info`, `read_file`; drop its `capability` (optional in the type now).
- `capabilities/capabilities.json`: capability `files` (lazy), tools `files_search`, `files_summarize` (remote).
- Logs: connector, operation, status, `ms`, counts. Never patterns, paths, file text or summaries.
- Tests: share fan-out order and first-N cut; a slow or offline share skipped and reported; byte cut on a multi-byte boundary; the response ceiling aborts; non-allowlisted upstream tool never called; directories and non-text skipped; summarizer failure doesn't leak text; 401 → needs-reconnect and message; accounts needs-reconnect branches (no connection, `invalid_grant`, refresh succeeds, other failure, API-key connector).
- Constellation repo (separate, not phase 4): `limit` on `find_files`/`grep_files`, `max_bytes` on `read_file` with `truncated` and `total_bytes`.

### WP-8 — App: OAuth connect (after WP-6 contract; parallel with WP-6)
Sonnet implementor. Read-back templates were dropped from this WP on 2026-12-02 (review item 8).
- `AccountsClient.startConnect(connector)` → `authorizationUrl`. OAuth rows: Connect (`available`), Reconnect (`needs_reconnect`), Disconnect (`own`, `DELETE /credentials/{connector}` behind a confirm dialog); `unavailable` stays dimmed. Opens the URL in a Custom Tab (`androidx.browser`, declared explicitly at the version AppAuth resolves).
- `ConnectDoneActivity`: exported, intent filter for `com.mahasamuha.assistant.connect` (path `/callback`). It only forwards the redirect URI to `MainActivity` (`CLEAR_TOP | SINGLE_TOP`); `MainActivity` parses it (`state`, `code`, `error`, `iss`; never logged) and posts it to `POST /connect/{connector}/finish`. The connector is the one whose Connect was tapped, remembered in memory with the authorization `state`; a redirect carrying another state is ignored and the screen just refreshes. The outcome shows on the connections screen. The connections screen still re-fetches `/connectors` on resume.
- Error reasons `connector_unavailable`, `upstream_discovery_failed`, `wrong_auth_kind` get messages in `ConnectionsLogic`.
- Tests: row actions per status, message per `status` and reason. On device: the Custom Tab → custom-scheme redirect, including when Asterism skips its consent screen for a returning user (no fresh tap before the redirect).

### WP-9 — Second person (user-driven)
- Identity provider binding, their sign-in, connections, a grant or two; a week of use. Notes in `docs/phase4-notes.md`.

### WP-10 — App: open or share a found file in Claude (after WP-7; added 2026-12-05)
Sonnet implementor. Design: `docs/phase4-plan.md` §2 (the 2026-12-05 row), §5 "Constellation", §6, §7. Result shapes: `docs/phase4-api.md` §5 (`{ share, host?, path }`).
- **Session file list:** the tool loop records every `{ share, host?, path }` (and the summary, when there is one) that `files_search` and `files_summarize` return during the session, and clears the list when the session ends.
- **Targets table:** one entry per target: an id, a spoken label, an Open launch and a Share launch, each optional. For `claude`:
  - Open: `https://claude.ai/new?q=<prompt>`, aimed at package `com.anthropic.claude`; the browser when that package doesn't resolve.
  - Share: `ACTION_SEND` with `text/plain` to the same package; the system chooser when it doesn't resolve.
- **Phone tools** `open_file_in({ share, host?, path, target })` and `share_file_with({ share, host?, path, target })`:
  - `target` is an enum of the targets that support that action.
  - The file must match an entry in the session list exactly. If not, an error tells the model to search first. An unknown target gets an error that lists the supported ones.
  - Policy: Report ("Opening it in Claude"), no confirmation.
  - Launch only while the panel is visible. On a locked phone, ask for the keyguard to be dismissed first.
  - Both tools go in the `files` capability, as local tools, so they're offered whenever the files tools are.
- **Prompt template** (phone code, never model text): for example, "Using Constellation, open the file `<path>` in the share `<share>` on host `<host>`.", with the host clause left out when there is no host. A link with control characters or line breaks is refused. URL-encode `q` and cap the prompt well under the roughly 14,000-character limit Anthropic documents for desktop.
- **Panel:** a files pill on answers that used a files tool, expanding to the file list, with Open and Share pills per target (§6).
- **Tests:**
  - template building: quoting, host present and absent, control characters refused, encoding
  - a file not in the session list is refused
  - an unknown target gets an error
  - the fallbacks are chosen when the package doesn't resolve (fake package manager)
  - pills per target
  - the list is cleared at session end
- **On device:**
  - both launches, by voice and by pill
  - the Claude app disabled: the browser and the chooser
  - the phone locked
  - recheck the undocumented link and share behavior after Claude app updates

## Order and parallelism

```
WP-K ─┬─ WP-1 ─ (V1) ─ WP-2 ─ WP-3 ─┬─ WP-4
      │                             └─ (V3) ─ WP-6 ─ WP-S ─ WP-7 ─ WP-10
      └─ WP-5 (UI against contract) · WP-8 (against contract)
                                                   └─ WP-9
```
Deploy and check on the home server after WP-2, WP-3 (then the env-key removal commit), WP-4, WP-7 (with WP-S). Each deploy is usable on its own; WP-2 must leave the existing user's behavior unchanged.

## Verification

- Per WP: `pnpm typecheck` in each touched service; `./gradlew :app:assembleDebug` for app WPs; `docker compose -f compose.yaml -f compose.build.yaml up -d --build` on the workstation.
- WP-2: phone round trip unchanged; Bifrost dashboard shows spend on the adopted VK; a token for an unknown principal with no grant gets the spoken "no access" line.
- WP-3: `docker compose exec mcp env` shows no provider keys after the follow-up; search/weather/music still work; `GET /connectors` never contains a secret (grep response).
- WP-4: grant, use, revoke as the second principal; next request loses the tool / the LLM.
- WP-6/8: connect Constellation from the phone; the row shows Connected; Disconnect revokes upstream. Replay a used `state` → rejected.
- WP-S: a summarize request from the MCP container shows spend on the asking person's VK in Bifrost; a request over the limits is refused before any model call.
- WP-7: "which file has the shopping list?" answers with share, path and a short summary, without file text in the gateway's body log; a search across all shares in one call; a later phone call asks first (outside content); revoke in Asterism → spoken reconnect message and row shows Needs reconnect (if Asterism's revocation leaves the refresh token valid, the forced refresh keeps the row active: record which).
- WP-10: "open the shopping list in Claude" opens a new Claude chat with the file's share, host and path filled in and not sent; Claude reads it through its own Constellation connector; the Share pill opens the "Send to" sheet; a made-up path is refused.
- Before each commit: diff check for hosts, IPs, domains, real IDs (CLAUDE.md).
