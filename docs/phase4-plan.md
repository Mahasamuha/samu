# Phase 4 — Principals, credentials, and connectors (plan)

Status: started 2026-11-30. WP-K (kickoff docs), WP-1 (accounts scaffold), WP-2 (per-person virtual keys), V1 and V2 are done; WP-3, WP-4 and WP-5 are built (WP-3 after a review-fix round: hardening, a Bifrost filter proxy, a shared server package); WP-6 and WP-8 are deployed (2026-12-04). 2026-12-05: Constellation becomes find-and-summarize (§2), with a summarizer service (WP-S) ahead of WP-7; WP-S and WP-7 (the files tools and the Constellation client) are built, not yet deployed. Planned 2026-10-31; revised at kickoff with the review in `docs/phase4-implementation.md`. Builds on phase 3.5 (`docs/phase3.5-plan.md`, done). Work packages: `docs/phase4-implementation.md`. Routes, payloads, errors and schema: `docs/phase4-api.md`, which wins over this file on details.

## 1. Goal

Let a second person use and configure Samu on their own phone without full multi-user product work:

- Each person can bring their own keys (Anthropic, Pirate Weather, Brave, Plex, and so on) and connect their own accounts on predefined MCP services.
- The owner of a key can share it with another person. Shared keys stay on the server; the grantee never sees them.
- Tools a person can't resolve a credential for simply don't appear in their session.

Non-goals for this phase:

- Self-service sign-up. Who can use Samu is still decided in the identity provider (application binding to a user or group).
- Arbitrary MCP servers. Only connectors in the catalog (§5) can be connected.
- Sharing OAuth connections, in any form (§2).
- Admin UI beyond what the app needs.

## 2. Decisions

| Decision | Rationale |
|---|---|
| Identity = identity-provider `sub` | The gateway already verifies it on every request and rate-limits by it. A principal row is created on first authenticated request; no separate sign-up. Other phones only ever see an internal principal id and display name, never the `sub`. |
| Internal token to MCP, minted by accounts (2026-11-30) | The MCP service never receives the user's token. Per `/mcp` request the gateway exchanges the phone's token at accounts for an internal token (Ed25519 JWT, `iss: samu-accounts`, `aud: samu-internal`, `sub` = the user, 60 s) and passes that on. Forwarding the user's token would hand a compromised MCP container (untrusted content, outbound internet, most plausibly a supply-chain compromise) a token the public gateway accepts for ~10 minutes: spending that person's budget, managing their keys and grants. Accounts mints, not the gateway: a gateway that signed could mint for any user and drive MCP as anyone; with accounts minting, a compromised gateway can only obtain tokens for people whose real tokens it already sees. Asymmetric, so verifiers can't mint. Accounts holds the private key in memory only, rotates it every 7 days, each key valid 9 days, and stores the public keys for MCP. Accounts still verifies the real user token on the gateway's routes. No principal header exists anywhere. |
| Secrets never reach a phone | Unchanged non-negotiable. Keys are entered on the phone and sent once, write-only; OAuth tokens for upstream services are held only on the server. |
| API-key credentials are shareable | Grant = (grantee, connector, credential). Only the credential's owner can create or revoke one. |
| OAuth connections are **never** shareable | The data model has no grant path for them, not a hidden one. A connection is a person's account on another service. |
| Grant screens warn about acting as the owner | Shown on every grant and on the grantee's view of a shared connector: the grantee acts on behalf of and as the owner (usage billed and logged to the owner; for account-scoped keys such as Plex, they browse the owner's account). |
| Credentials are write-only through every API | Set, replace, delete, and status. Never read back. |
| Connector catalog lives in code | Predefined connectors only; a catalog entry is a reviewed code change, not a database row. |
| Control plane separate from tool execution | The MCP container reads untrusted web content and stays isolated (no master key, no database, no Bifrost admin access). A new **accounts** service owns secrets. |
| Bifrost: one virtual key per principal | Budgets and cost tracking per person. The Anthropic key behind it is a credential like any other: the principal's own, or one granted to them. |
| Anthropic keys resolve at provisioning time (2026-11-30) | Bifrost pins a virtual key to provider keys (`key_ids`), so LLM credential resolution happens when keys and grants change, not per request: each such change re-pins the affected virtual keys before it returns, so revocation still takes effect on the next request. Full per-person Anthropic keys were kept (own key → own provider key; granted key → the owner's). |
| Catalog lives in accounts only (2026-11-30) | The MCP service knows only which connector each of its built-in tools needs. Everything else (upstream URL, tool allowlist, confirmation templates, capability text) reaches it in accounts' resolve response. |
| Drizzle for the accounts service (2026-10-31) | Typed schema and generated SQL migrations without Prisma's engine binary. |
| No Bifrost MCP-gateway spike (2026-10-31) | Build our own (§8). Bifrost's MCP gateway would tie connectors to Bifrost and put untrusted upstream content in the same container as its admin API; the saving didn't justify the spike. |
| Body logs kept only for allowlisted subjects (2026-11-30) | The gateway's body log and debug toggle capture prompts and replies (contacts, texts, location). With a second person they would capture that person's too. `LOG_BODY_SUBJECTS` limits both to listed subjects; unset logs no bodies. |
| Constellation is the first OAuth MCP connector | It sits behind Asterism, so the full OAuth path (start, finish, token storage, refresh) is exercised against a server we control before any third-party one. |
| Constellation is read-only for now (2026-12-02; narrowed to find-and-summarize 2026-12-05, below) | Its write tools edit whole files, so even a one-line change is a read-modify-write of the whole file by the model, and a read-back can't show what changed. Reads still exercise the full OAuth path. Writes wait for an assistant-shaped surface: list or append operations on the Constellation side, or a narrow tool in Samu's MCP service (plan §6, notes and shared memory). Read-back templates (plan §4b) wait for the first remote action tool. |
| Constellation is find-and-summarize, not read (2026-12-05) | The assistant finds where files are, across shares in one call, and tells the person what a file is about and where it is (share and path, the "link"); it never edits files and never reads a whole file into the conversation. The MCP service exposes its own two tools, `files_search` and `files_summarize`, backed by Constellation's tools (an **adapter connector**), instead of re-exposing Constellation's tools under a prefix. Constellation's search tools take one share per call, so a multi-share search through them would be several model round trips; its `read_file` returns whole files and a line range doesn't bound size. Own tools also mean our descriptions, our result shapes and no upstream `tools/list` at session start. Downloading a file to the phone or opening it in Claude later consumes the same share-and-path link. |
| A summarizer service turns file content into summaries (2026-12-05) | The MCP service can't summarize itself: it holds untrusted content and must not reach Bifrost. A small private **summarizer** service does: called only by the MCP service with the person's internal token, it looks up that person's own virtual key at accounts and calls Bifrost through `bifrost-filter`, so each summary is billed to the person who asked. Fixed prompt, capped input and output. Prior art: Claude Code's `WebFetch` (a small model reads the page, the main model gets the answer), Anthropic's multi-agent research system (sub-agents compress what they read), and the dual-LLM pattern (Willison, 2023; CaMeL, 2025): the model that acts doesn't read the untrusted content. A summary can still carry injected text, so summarized results still count as outside content. MCP sampling (the client's model summarizes) was the spec-native alternative; it needs sessions and server-to-client requests on our stateless JSON transport and a handler in the app, for no gain once the summarizer bills the person's own key. Consequence: a compromised MCP container can spend the budget of people whose requests pass through it, within a token's 60 s and only on capped summaries; it can already resolve those people's other credentials. |
| Files limits are set on the MCP service (2026-12-05) | `FILES_MAX_RESULTS`, `FILES_MAX_DOCUMENTS` and `FILES_MAX_DOCUMENT_BYTES` cap what one call takes from Constellation and sends to the summarizer: the first N results (no relevance ranking without an index), each document cut to a byte limit. The MCP service enforces them now; Constellation gains `limit` and `max_bytes` arguments so the cutting moves to the source, and the MCP service keeps its own limits anyway. |
| Open or share a found file in Claude (2026-12-05) | A found file's link can go to the Claude app, which reads the file through the person's own claude.ai Constellation connector, so Samu still never reads it. Two phone tools with a target list, `open_file_in` and `share_file_with` (`target` is an enum, only `claude` for now), not one tool per app: a new target is one table entry, and the model can tell the person it can't open a file in an app that isn't listed. **Open** launches `https://claude.ai/new?q=<prompt>`: a new chat with the prompt filled in, not sent (a browser if the app is missing). **Share** sends the prompt as text (`ACTION_SEND`) to the Claude app, whose "Send to" sheet offers a new session or a recent chat. Found files in the panel get an Open and a Share pill per target. The person presses send in Claude, and that is the confirmation. Neither route is documented for Android chats: Anthropic documents mobile links only for Claude Code (`claude://code/new?q=`), `claude://claude.ai/new?q=` only on desktop, and no Android share target. Both rest on a device check (Pixel 8, 2026-12-05): both `claude.ai/new?q=` forms open a new chat with the prompt filled in and not sent, under the app's own "Use caution before sending" banner, and a share opens the "Send to" sheet. An app update can break either, so Open falls back to Share, and Share to the system chooser. The prompt is a fixed template built on the phone from the file's link. The model supplies none of its text, and only files a files tool returned in this session can be named. |
| The authorization server redirects to the app (2026-12-02) | The native-app pattern (RFC 8252) users expect: Approve lands in the app. The first build redirected to a public gateway callback that sent a second redirect to the app, and Chrome dropped that hop: the consent page's CSP `form-action` covers the whole redirect chain of its form and allows only the registered redirect URI's origin. With the app's scheme as the redirect URI, the app hands `code` and `state` to an authenticated `finish` route; accounts requires the state to belong to the caller, so a code caught by another app can't be redeemed, and the PKCE verifier stays on the server. The gateway loses its only public route that did work. |
| oauth4webapi for accounts' OAuth client (2026-12-02) | No dependencies, by the author of `jose` (already used); covers RFC 9728 discovery, PKCE, resource indicators, the RFC 9207 `iss` check, refresh and revocation. The MCP SDK's helpers would bring express, hono, cors and cross-spawn into the service holding the master key, and their discovery quietly falls back to the MCP URL's origin when protected-resource metadata is missing. |

## 3. Concepts

- **Principal:** a person, keyed on the identity provider's `sub`. Holds a display name (from OIDC userinfo) for grant screens.
- **Credential:** a secret owned by exactly one principal, for one provider. Kinds: `api_key` (pasted, shareable) and `oauth_connection` (access + refresh token for one upstream MCP server, never shareable).
- **Grant:** lets a grantee use one connector through one of the owner's `api_key` credentials. A wildcard grantee ("everyone who can sign in") is allowed.
- **Connector:** a catalog entry: what the provider is, how it authenticates, which tools it exposes, and each tool's confirmation policy.

### Credential resolution

For a principal and a connector, fixed order:

1. The principal's own credential.
2. An explicit grant to the principal.
3. A wildcard grant.
4. None: the connector's tools are left out of the session.

Accounts logs each resolution (credential ID, never the secret, with the principal and connector). The gateway caches the virtual-key lookup, so for LLM requests that is once per cache fill, about once a minute per person; Bifrost logs each request against the person's virtual key. Together they are the audit trail and the per-person cost record for providers Bifrost doesn't track.

## 4. Architecture

```
Phone ── HTTPS + bearer ──▶ Reverse proxy ──▶ Auth gateway
                                                 │  verifies JWT, forwards the bearer; each service re-verifies it
                         ┌───────────────────────┼─────────────────────────┐
                         ▼                       ▼                         ▼
                   bifrost-filter          MCP service (tools net)   Accounts service (new)
                   (llm-edge net;          resolves credentials      DB + master key; credentials,
                   POST /v1/responses      per call from accounts;   grants, OAuth connect + refresh,
                   only)                   MCP client to upstream    Bifrost provisioning
                         ▼                 connectors                (direct to Bifrost admin)
                   Bifrost (llm net)                                        │
                   VK per principal                                         ▼
                                                               Upstream authorization servers
                                                               (Asterism for our own MCP servers)
```

### Auth gateway

- After verifying the JWT, forward the phone's `Authorization` header to the MCP service and accounts, which verify it again (§2). To accounts it also sends its service token.
- `/v1/responses`: look up the principal's virtual key from accounts (in-memory cache, 60 s, dropped on an upstream 401/403) instead of the static `UPSTREAM_VIRTUAL_KEY`. No virtual key means 403 `no_model_access`, which the app speaks.
- The connect flow ends in the app, not the gateway (2026-12-02): the authorization server redirects to the app's own scheme, and the app posts the result to `POST /connect/{connector}/finish` with its token.
- Routes are matched by method and path pattern, path parameters validated before forwarding. Credential, grant and connect writes take a second, stricter rate limit.
- New routes, each added to the allowlist and to `docs/plan.md` deliberately when its work package ships (payloads in `docs/phase4-api.md`):

| Route | Auth | Purpose |
|---|---|---|
| `GET /connectors` | bearer | Catalog with per-principal status: connected (own), shared to you (with owner), available, not available |
| `PUT /credentials/{connector}` | bearer | Set or replace an API key. Body is the key; response is status only |
| `DELETE /credentials/{connector}` | bearer | Remove own key or OAuth connection |
| `POST /grants` / `DELETE /grants/{id}` / `GET /grants` | bearer | Owner manages grants on own API-key credentials. `GET` also returns the known principals for the grantee picker |
| `POST /connect/{connector}/start` | bearer | Returns the upstream authorization URL with a random, short-lived, single-use `state` (stored hashed) |
| `POST /connect/{connector}/finish` | bearer | The app posts the authorization response (`state`, `code`, `iss`) it received on its redirect URI. Accounts checks the state belongs to the caller, exchanges the code and stores tokens |
| `GET /oauth/client-metadata.json` | public | CIMD (Client ID Metadata Document) for Samu as an OAuth client to upstream servers; built by the gateway |

### Accounts service (new)

- TypeScript on Node, strict, pnpm, like the gateway and MCP service. Private network only; reached from the gateway (for the routes above) and from the MCP service (credential resolution).
- Postgres. Persistent volume; backed up with the rest of the server.
- Owns: principals, credentials, grants, OAuth connections, pending OAuth flows, principal → Bifrost virtual key mapping.
- On the `llm` network as well, for Bifrost's admin API (provisioning virtual keys and provider keys). It is not internet-facing directly, which is why this is acceptable here and not in the gateway.
- Owns the connector catalog (§5).
- Internal API for the MCP service: `POST /internal/resolve` returns, for the principal and the connectors that request needs, the secret or a fresh access token, plus for OAuth connectors the upstream URL, tool allowlist, confirmation templates and capability text. The MCP service caches nothing past the request except upstream tool definitions (never tokens).
- Network topology: accounts sits on `control` (with the gateway), `resolve` (with MCP), `summarizer-accounts` (with the optional summarizer), `llm` (Bifrost admin) and `db` (Postgres). MCP never reaches Bifrost or the database (`docs/phase4-implementation.md`).
- Token refresh: serialized per connection (row lock or advisory lock), because refresh tokens rotate and a race loses the connection.

### Encryption at rest

- One master key from env (`ACCOUNTS_MASTER_KEY`), never in the database or image.
- AES-256-GCM per secret, random 96-bit nonce, the row's table, principal and connector as associated data so a ciphertext can't be moved to another row or table.
- Key version stored per row, so the master key can be rotated by re-encrypting.
- No KMS or Vault. Overkill for this deployment.

### MCP service

- Verifies the internal token (§2, minted by accounts) against the public keys accounts serves, cached, refetched on an unknown `kid`. It never sees the user's token and no longer talks to the identity provider. `buildServer()` becomes `buildServer(principal)`. Tools register only when accounts resolves a credential for their connector, so availability per person falls out of resolution.
- Per-principal availability reaches the phone through `capability://index` (phase 3.5): the index lists only capabilities whose required remote tools registered for this principal. Connector capabilities come from the accounts catalog; their text never comes from upstream servers. The phone's index cache is keyed to the principal and deleted on sign-out.
- Existing tools (`web_search`, `get_weather`, `music_find`) read their key from accounts instead of env. Env keys become a migration path only (§8 step 2), then go away.
- New: an MCP client to upstream connectors, with the principal's token for that upstream. For Constellation (an adapter connector, §2) it backs the service's own `files_search` and `files_summarize` and calls only the catalog's allowlisted upstream tools; nothing upstream is shown to the phone, and session start never contacts Constellation. A future pass-through connector would re-expose allowlisted upstream tools as `<connector>__<tool>`, with annotations from the catalog (upstream annotations aren't trusted) and about 2 s per upstream at session start (the phone gives `tools/list` 4 s).
- Files limits (§2): the first `FILES_MAX_RESULTS` search results, the first `FILES_MAX_DOCUMENTS` files per summary, each cut to `FILES_MAX_DOCUMENT_BYTES`, and a ceiling on any upstream response body. File text goes only to the summarizer, never back to the phone.
- Stays stateless; the per-request upstream connection can be pooled later if latency calls for it (measure first).

### Summarizer service (new, 2026-12-05)

- Optional: Without the summarizer (`SUMMARIZER_URL` unset on the MCP service and `ACCOUNTS_SUMMARIZER_TOKEN` unset on accounts), `files_summarize` isn't registered; `files_search` still works, and the model gets share-and-path links only. File text never reaches the assistant's model: only summaries do, and only when the summarizer is on. Enabling it is configuration only: the summarizer container, its two tokens, and `SUMMARIZER_MODEL` in accounts' `ALLOWED_MODELS`.
- TypeScript on Node like the others; stateless, no database. Contract: `docs/phase4-api.md` §3a.
- Called only by the MCP service (its own service token plus the internal token). Verifies the internal token itself, gets the person's virtual key from accounts (`GET /internal/summarizer/virtual-key`, its own caller token, 60 s cache), and calls Bifrost's `POST /v1/responses` through `bifrost-filter`.
- One call per request: a fixed prompt in code, documents passed as data, a document count, an input byte ceiling and an output token cap of its own.
- Networks: three internal ones with one peer each: `summarize` (MCP service), `summarizer-accounts` (accounts) and `summarize-llm` (the filter). Not on `resolve`: the MCP service accepts any valid internal token, so a summarizer that could reach it could replay the token it receives. Not on the gateway's networks, never on `llm`, no outbound access.
- The gateway hands the MCP service internal tokens with at least 45 s left (was 10 s), so an upstream fetch followed by a summary fits in one token.

### Bifrost

- The gateway reaches Bifrost only through `bifrost-filter`, a small nginx proxy on a `llm-edge` network (gateway + filter) that allows only `POST /v1/responses`. The gateway is not on Bifrost's `llm` network. Bifrost's admin API shares the inference port and the OSS edition has no scoped API keys, so without the filter a compromised gateway was one password away from full Bifrost admin. Accounts stays on `llm` for provisioning.
- One virtual key per principal, each with its own budget. New principals get a default budget from accounts' config.
- A principal's own Anthropic key: registered in Bifrost as a provider key and pinned to their virtual key (`key_ids`, which the current config already uses).
- A principal using a granted Anthropic key: their virtual key is pinned to the owner's provider key; budget and cost stay on the grantee's virtual key.
- Re-pinned synchronously whenever an Anthropic key or grant changes (§2). A principal with nothing to resolve has their virtual key deactivated, not deleted.
- **Verify before building (V1):** that Bifrost's admin API on the deployed version can create provider keys and virtual keys, set and update `key_ids`, and that API-made changes survive a restart with the config file mounted read-only.

## 5. Connector catalog

Each entry:

- `id`, display name, provider.
- `auth`: `none`, `api_key`, or `oauth_mcp` (upstream MCP URL; authorization server discovered per the MCP spec, RFC 9728 protected-resource metadata).
- For `oauth_mcp`: scopes to request; tool allowlist; per tool, `readOnlyHint` and a confirmation template.
- Shareable: derived from `auth` (only `api_key`), not configurable.

Initial entries:

| Connector | Auth | Notes |
|---|---|---|
| Anthropic (LLM) | `api_key` | Via Bifrost, not the MCP service |
| Brave Search | `api_key` | `web_search` |
| Pirate Weather | `api_key` | `get_weather` (phone's Open-Meteo stays the fallback) |
| Plex | `api_key` (token + server URL) | `music_find`. The grant warning matters most here: it's an account credential |
| Constellation | `oauth_mcp` via Asterism | First OAuth connector, below |

### Constellation (first OAuth connector)

- **Client identity:** Samu registers with Asterism through CIMD (the metadata document route above). Asterism already accepts CIMD clients; no DCR.
- **Consent:** each person connects once from the app; the browser goes through Asterism and the identity provider. Refresh is silent after that. Asterism's short-lived `admin` scope is never requested. Asterism has no read-only scope (V3, `docs/phase4-notes.md`): Samu requests `relay` and `offline_access`, and the token itself could write, so the tool allowlist below is what keeps Samu read-only.
- **What the assistant gets (2026-12-05):** two tools of the MCP service's own, no upstream tool directly (§2, `docs/phase4-api.md` §5):
  - `files_search`: find files by name or content, across all the person's shares (or named ones) in one call; returns share-and-path links, first N, unranked.
  - `files_summarize`: summaries of up to N files, made by the summarizer from each file's first bytes; returns a summary per file with its link. File text never reaches the assistant's model.
  - Both read-only, no confirmation, outside content (§7).
- **Upstream allowlist** (what those tools may call): `list_shares`, `find_files`, `grep_files`, `file_info`, `read_file`. Left out: `list_directory` (not needed yet), `write_file`, `edit_file`, `create_directory` (whole-file editing is the wrong surface for a voice assistant, §2), `delete`, `move`, `copy` (a misheard path on a destructive operation is a bad trade).
- **Constellation changes wanted** (its repo, not phase 4 work): `limit` on `find_files` and `grep_files` (first N in traversal order) and `max_bytes` on `read_file` (first N bytes on a character boundary, plus `truncated` and `total_bytes`), so the limits apply at the source. Later: download a file to the phone.
- **Scope of access:** whatever the person's own Constellation access is. A Constellation-side per-client share allowlist (feature request filed with Constellation) would let Samu be restricted to, for example, a notes share. Until then, the requested scope and the tool allowlist are the only restrictions.
- **Use case to test:** "where are my notes about the boiler?" / "which file has the shopping list?": the file's share and path, with a one- or two-sentence summary. Writing ("add milk to the shopping list") is deferred until there is a list- or append-shaped surface (§2).
- **Open or share in Claude (planned, WP-10, §2):** the link `{ share, host?, path }` from either files tool goes to the Claude app, which reads the file itself. This needs Constellation connected in the person's claude.ai account too, separately from Samu. `host` is in the link when `list_shares` reports one, and stays optional until Constellation always does. A share name on two hosts with no host given is skipped as `ambiguous_share` rather than guessed.
- `list_hosts`: include only if share disambiguation needs it in practice.

## 6. App changes

- **Connections screen** (setup/options screen, plan §5b): one row per catalog connector with status.
  - API-key connectors: paste field, write-only; shows "set" or "shared by <name>", never the value.
  - OAuth connectors: Connect / Disconnect. Connect calls `/connect/{connector}/start` and opens the URL in a custom tab; the authorization server redirects to `com.mahasamuha.assistant.connect:/callback`, where the app posts the result to `/connect/{connector}/finish` and refreshes the screen (RFC 8252, the native-app pattern). A custom scheme separate from AppAuth's (`com.mahasamuha.assistant:` takes any path, so a redirect on it would land in AppAuth's receiver); App Links were not chosen, since they would need another public route for `assetlinks.json`.
  - Shared connectors show the act-as-owner warning on the grantee side too.
- **Grant screen** on each of the person's own API-key credentials: add or remove grantees from the list of known principals. The warning is shown before a grant is confirmed and is part of the confirm dialog, not a footnote.
- **Session:** unchanged. The tool list still comes from `tools/list`; a person without a credential for a connector just doesn't get its tools, and skills that need them drop out (plan §4b).
- **Read-back templates:** not in phase 4. With Constellation read-only (§2) there is no remote action tool yet; the phone-side `_meta` preprocessor (plan §4b) is built with the first one.
- **Found files in the panel (WP-10, §2):** an answer that used `files_search` or `files_summarize` carries a files pill, like the sources pill on search answers. Tapped, it lists the files (path, share, and the summary if there is one), each row with an Open and a Share pill per target: two pills while Claude is the only target, with later targets behind a "⋯" menu. A pill runs the same launch as the tools. By voice, "open it in Claude" maps to `open_file_in`, and "share it with" or "send it to Claude" to `share_file_with`.
- Spoken errors: "You don't have access to the assistant's language model yet" for a missing virtual key; "Your <connector> connection needs to be reconnected" when a refresh fails (and the app shows the row as disconnected).

## 7. Security notes

- No public route does work for the connect flow (2026-12-02): `finish` requires the user's token. `state` is 32 random bytes, stored only as a hash, bound to the principal and connector, single-use, and expires in 10 minutes; the PKCE verifier is stored encrypted with it and never leaves accounts. A code intercepted on the phone by another app registered for the same scheme is useless without the caller's token and the verifier.
- The only redirect URI is the app's own scheme, published in the client metadata document. No open redirect parameter.
- Credential write routes are rate-limited separately and logged (principal, connector, action), never with the value.
- Grantee lists are visible only to the credential's owner. A grantee sees the owner's display name and nothing else about the credential.
- Revoking a grant takes effect on the grantee's next request (resolution is per call).
- Upstream MCP output is untrusted content: it counts as outside content for the confirmation policy (plan §2), same as search and weather. That includes summaries of it (§2).
- The summarizer gives the MCP service indirect, capped use of the model, billed to the person whose internal token it holds (§2). Its own limits (documents, input bytes, output tokens) hold even if the MCP service is compromised.
- Opening or sharing a file in Claude (§2) hands a prompt to an agent that may hold more of Constellation's tools than Samu's allowlist, write tools included. The prompt is built on the phone from a fixed template and a link a files tool returned in this session; the model writes none of it; the path is quoted, and a link with control characters or line breaks is refused. Nothing is sent until the person presses send in Claude. A file name is still untrusted text inside the prompt, so the app's banner and the person's look before sending are the last check.
- The MCP service can now reach accounts. Its service token allows only resolve and needs-reconnect, always with a valid user token, so a compromised MCP container can get secrets only for principals whose tokens pass through it.
- The gateway can reach only `POST /v1/responses` on Bifrost (the filter, §4), so a compromised gateway can't use Bifrost's admin API.
- Body logs and the debug toggle are limited to `LOG_BODY_SUBJECTS` (§2), so a second person's prompts aren't kept by default.

## 8. Rollout

Each step is usable on its own.

0. ~~Spike: Bifrost's MCP gateway.~~ Dropped 2026-10-31 (§2). Bifrost documents per-user OAuth and per-user headers for upstream MCP servers, which could have replaced much of steps 3–5, but using it as an aggregator ties connectors to Bifrost and puts untrusted upstream content in the same container as Bifrost's admin API.
1. **Principals + per-principal virtual keys.** Accounts service, database, gateway lookup of virtual key by principal. Seed the existing user's principal with today's virtual key. No behavior change for the existing user.
2. **API-key credentials.** Encryption, write-only routes, MCP service resolving keys from accounts. Migrate today's env keys into the existing user's credentials, then remove them from env.
3. **Grants.** Grant routes, resolution order, wildcard grants, app connections and grant screens with the warning.
4. **OAuth connect flow + Constellation.** CIMD document, connect start/finish, token storage and serialized refresh (done). Then the summarizer service, and the MCP client to Constellation behind `files_search` and `files_summarize` (§2, §5). Then opening or sharing a found file in Claude (WP-10, §2).
5. **Second person.** Identity provider access for them, their own connections, a grant or two; a week of real use.

Exit criterion as for other phases: used daily for a week by both people without reaching for a workaround.

## 9. Open questions

- Whether the second person needs anything beyond the identity provider's existing sign-in (local accounts in Asterism exist but aren't needed if they're in the identity provider).

Resolved: Bifrost's admin API (V1, `docs/phase4-notes.md`), display names (V2: userinfo), ORM (Drizzle), per-principal Anthropic keys (kept), the Bifrost MCP spike (dropped), app link vs custom scheme (custom scheme, §6).

## 10. Docs updated at kickoff (2026-11-30)

- `docs/plan.md`: decisions table (rows from §2), §4 architecture, gateway route allowlist, §5 phase list renumbering, risks (stored secrets, the finish route).
- `CLAUDE.md`: "one user", the gateway's "state is limited to…" line, the route allowlist, the env var list (`UPSTREAM_VIRTUAL_KEY` goes away), repo layout (`accounts/`), current phase.
- `deploy/`: accounts service and Postgres in compose; env templates with placeholders only.
