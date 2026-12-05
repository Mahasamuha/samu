# Deploy: auth gateway + Bifrost + MCP server + summarizer + accounts

Six containers (seven with the optional summarizer, see "Enabling the summarizer") on private networks: `llm-edge` (gateway, Bifrost filter), `llm` (Bifrost, Bifrost filter, accounts), `tools` (gateway, MCP), `control` (gateway, accounts), `resolve` (MCP, accounts) and, with the optional summarizer, three internal networks with one peer each: `summarize` (MCP), `summarizer-accounts` (accounts) and `summarize-llm` (Bifrost filter); and `db` (accounts, Postgres; no outbound access). The gateway is not on `llm`: its only path to Bifrost is the filter, a pinned unprivileged nginx that forwards `POST /v1/responses` and answers 404 to everything else, so even a compromised gateway can't reach Bifrost's admin API (virtual keys, provider keys). Only accounts, with its admin credentials, reaches that API. The MCP server can reach accounts but never Bifrost or Postgres, and holds no provider keys: it asks accounts for the caller's keys on every request; only accounts reaches Postgres. Only the gateway publishes a port, and only to the address in `GATEWAY_BIND` (loopback by default), so the reverse proxy is its only way in. Everything else publishes nothing, and every container runs with a read-only root filesystem, no capabilities and `no-new-privileges` (Postgres keeps the few capabilities its entrypoint needs). The gateway, MCP, summarizer, accounts and the filter also have memory and process limits (`mem_limit`, `pids_limit`: 256m/128 each, 64m/64 for the filter); Bifrost and Postgres have none on purpose, until real usage is measured. The accounts service creates and pins each person's Bifrost virtual key; the gateway asks it for the key on every `/v1/responses` (cached for a minute), so no virtual key needs to live in an env file.

```
phone ──HTTPS──▶ reverse proxy ──▶ gateway (:8080 in container) ──┬─ /v1/responses ─▶ bifrost-filter:8080 ─▶ bifrost:8080 ──▶ Anthropic
                                                                   └─ /mcp ─────────▶ mcp:8080 ─────────────▶ Brave Search API
```

Before each `/v1/responses` the gateway gets the person's virtual key from `accounts:8080`; accounts talks to `bifrost:8080` directly for the management API.

For `/mcp` the gateway never forwards the phone's token. It exchanges it at accounts for an internal token (Ed25519, 60 seconds, per person), caches that until 45 seconds before it expires (so the MCP server always has time for an upstream fetch and a summarizer call), and sends it to the MCP server, which verifies it against public keys it fetches from accounts and then asks accounts for that person's keys. Accounts generates the signing keys in memory, rotates them weekly and keeps only their public halves in Postgres. There is nothing to configure for this.

## Files

| Tracked | Real copy (gitignored) | Contents |
|---|---|---|
| `.env.example` | `.env` | `GATEWAY_BIND` (host address and port for the reverse proxy), `PROXY_NETWORK`, `IMAGE_TAG` |
| `gateway.env.example` | `local/gateway.env` | Issuer, audience, accounts service token, `PUBLIC_BASE_URL` (required, https; the OAuth client metadata URL is built from it), rate limits (including the stricter write limit for credential changes and connects), body-log retention and the subjects whose bodies are logged |
| `mcp.env.example` | `local/mcp.env` | The accounts service token for MCP (`ACCOUNTS_MCP_TOKEN`, equal to the one in `accounts.env`), optionally search country and weather units (and `SEARCH_MAX_CHARS` and `SEARCH_MAX_PAGES`, which bound how much page text a search returns), and, only with the summarizer, `SUMMARIZER_URL` and `SUMMARIZER_MCP_TOKEN`. No provider keys: Brave, Pirate Weather and Plex keys are credentials in accounts |
| `summarizer.env.example` | `local/summarizer.env` | Optional (only when enabling the summarizer). The summarizer's service tokens (`ACCOUNTS_SUMMARIZER_TOKEN`, equal to the one in `accounts.env`; `SUMMARIZER_MCP_TOKEN`, equal to the one in `mcp.env`) and `SUMMARIZER_MODEL` (must be in accounts' `ALLOWED_MODELS`), optionally its document, input-size and output limits. No keys of its own: the person's virtual key comes from accounts on each request |
| `accounts.env.example` | `local/accounts.env` | Master encryption key, per-caller service tokens (the summarizer's is optional), issuer and audience, Bifrost admin URL, default budget and model allowlist, `PUBLIC_BASE_URL` (required at startup, must be https and equal the gateway's: the OAuth client id and redirect URI are built from it), optionally `CONSTELLATION_MCP_URL` (https), optionally `DATABASE_POOL_MAX` (connections to Postgres, default 10; lookups hold one while they call Bifrost) |
| (none; generated) | `local/postgres-password` | Password of the `accounts` database role, one line. A compose secret read by the Postgres init script and by accounts |
| (none; generated) | `local/postgres-admin-password` | Password of the Postgres superuser `postgres`, one line. A compose secret read only by Postgres |
| `bifrost.env.example` | `local/bifrost.env` | Anthropic API key, virtual key (only while the config still defines them; see the phase 4 migration) |
| `bifrost-admin.env.example` | `local/bifrost-admin.env` | Bifrost admin password. Loaded by both Bifrost and accounts |
| `bifrost/config.example.json` | `local/bifrost-config.json` | Bifrost config: provider key, virtual key name, model allowlist, budget |
| `bifrost-filter/nginx.conf` | (none; used as is) | The Bifrost filter's route allowlist. Nothing environment-specific in it, so there is no local copy |

The Brave, Pirate Weather and Plex settings are credentials stored in accounts, not environment variables. `music_find` needs the Plex token and the server's LAN IP address as the URL (containers can't resolve `.local` mDNS names), plus the name on the server's certificate: Plex's certificate is issued for a `*.plex.direct` name, not the LAN address, so it goes in the credential's certificate name field; the certificate is still fully verified. Get the token through plex.tv's PIN flow: it creates a "Samu" device in your account that you can revoke at any time. The MCP container must be able to reach the Plex server's LAN address.

Secrets stay in the env files, except the two database passwords, which are compose secret files. The Bifrost config refers to them as `env.ANTHROPIC_API_KEY`, `env.BIFROST_VIRTUAL_KEY` and `env.BIFROST_ADMIN_PASSWORD`.

Compose bind-mounts a secret file with its host permissions, and the containers read them as different users (Postgres as `postgres`, accounts as `node`), so both files must be world-readable (`chmod 644`). Protect it on the host with the directory instead: `chmod 700 local`.

### Placing the files on the server

The server needs this layout, with tracked files next to `compose.yaml` and only the gitignored real copies in `local/`:

```
compose.yaml  compose.proxy-network.yaml  compose.admin.yaml  .env
bifrost-filter/nginx.conf
postgres-init/01-accounts-role.sh
local/  (gateway.env, mcp.env, accounts.env, summarizer.env (only with the summarizer), bifrost.env, bifrost-admin.env, bifrost-config.json,
         postgres-password, postgres-admin-password)
```

- **Names must match exactly.** When a bind-mount source is missing, Docker creates an empty directory in its place instead of failing. A misplaced `nginx.conf` shows up as a "mount a directory onto a file" error; a misnamed `postgres-init/` fails silently, and Postgres initializes without the `accounts` role.
- **Tracked files must be readable by the container users.** Directories `755` and files `644` (`local/` itself stays `700`). A host with a restrictive umask (`077`) creates directories the containers can't read: Postgres logs `can't open '/docker-entrypoint-initdb.d/': Permission denied`.
- **Init scripts run once.** Postgres runs `postgres-init/` only on an empty data volume, so after a failed first start, restarting doesn't help: fix the files, then `docker compose rm -sf postgres accounts && docker volume rm <project>_accounts-db` (only while it holds nothing) and start again. Check with `docker compose exec postgres psql -U accounts -d accounts -c '\du'`.
- **After changing `COMPOSE_FILE`, recreate.** `up -d` doesn't recreate a running container when only the list of compose files changed. If the gateway still publishes a host port with the proxy override in use, `docker compose up -d --force-recreate gateway`; the `com.docker.compose.project.config_files` label on the container shows which files it was created from.

## Setup

1. Copy each example to its real location and fill in the placeholders. Generate the Bifrost admin password (`openssl rand -hex 24`), the accounts master key (`openssl rand -base64 32`), the two database passwords (`openssl rand -hex 24 > local/postgres-password` for the `accounts` role and `openssl rand -hex 24 > local/postgres-admin-password` for the superuser, then `chmod 644` both; see above for why) and the service tokens (`openssl rand -hex 32` each; the gateway's goes in both `gateway.env` and `accounts.env`, the MCP server's in both `mcp.env` and `accounts.env`; the summarizer's tokens are only for "Enabling the summarizer"). Use the same admin user name in `accounts.env` (`BIFROST_ADMIN_USER`) and in the Bifrost config (`admin_username`).
2. In `local/bifrost-config.json`, set the admin user name. A new install needs neither `providers.anthropic.keys` nor `governance.virtual_keys`/`budgets` there: people's keys are added through accounts (their Anthropic key and budget come with the credential and `DEFAULT_BUDGET_USD`). It does need the provider itself, as `"providers": {"anthropic": {"keys": []}}`: on a Bifrost with no `anthropic` provider, creating a provider key or a virtual key fails (`docs/phase4-notes.md`). Only an existing install that still defines them follows the migration below.
3. Set a spend limit on the Anthropic Console workspace too, as a backstop.
4. Start the stack. The first start creates the database: Postgres runs `postgres-init/01-accounts-role.sh`, which makes the `accounts` login role (no superuser, no create-database or create-role rights) and the `accounts` database it owns, so the service can run its own migrations. Init scripts run only on an empty data volume (see "Placing the files on the server" if the role is missing after a first start). The gateway, MCP and accounts images come from Docker Hub (`mahasamuha/samu-gateway`, `mahasamuha/samu-mcp`, `mahasamuha/samu-accounts`, and `mahasamuha/samu-summarizer` when enabled), published by `.github/workflows/images.yml` on every push to `main`; only the `deploy/` directory is needed on the server, laid out as in "Placing the files on the server":
   ```sh
   docker compose pull && docker compose up -d
   ```
   Set `IMAGE_TAG` in `.env` to a version such as `0.3.1` (or a `sha-<commit>` tag) to pin or roll back. To build from a checkout instead (development):
   ```sh
   docker compose -f compose.yaml -f compose.build.yaml up -d --build
   ```
   Every push to `main` gets a semantic version (tag `vX.Y.Z`, computed by `.github/scripts/next-version.sh` from conventional-commit subjects), and all images are published as `X.Y.Z`, `X.Y`, `latest` and `sha-<commit>`. `curl <gateway>/healthz` shows which version is running.
5. Point the reverse proxy at `GATEWAY_BIND` (see below).

The Bifrost config keeps these settings on purpose:
- `extra_fields_placement: "headers"`: removes Bifrost's metadata, including the provider's organization and workspace IDs, from response bodies and stream chunks. The gateway forwards only `content-type`, so none of it reaches the phone.
- `disable_content_logging: true`: Bifrost keeps cost and usage, not prompts and answers. Bodies are logged by the gateway, with retention.
- `enforce_auth_on_inference: true`: every request needs the virtual key.

The config store and budget usage live in the `bifrost-data` volume. `docker compose down -v` deletes them, which resets spend tracking.

## Reverse proxy (Nginx Proxy Manager)

How the proxy reaches the gateway depends on where it runs:
- **Proxy in Docker on the same host (recommended):** set `PROXY_NETWORK` in `deploy/.env` to the proxy's Docker network and add `COMPOSE_FILE=compose.yaml:compose.proxy-network.yaml` there too, so plain `docker compose` commands include the override. The gateway publishes no host port; the proxy forwards to `samu-gateway:8080` (a network alias, so it can't clash with another container named `gateway`).
- **Proxy elsewhere, or not in Docker:** set `GATEWAY_BIND` to an address the proxy can reach (loopback only works if the proxy runs directly on the host), and keep that port closed to the internet.

**During development** the stack can run on a workstation while the proxy runs on another host: set `GATEWAY_BIND` to the workstation's LAN address and a port, and point a separate proxy host at it. Note that ports published by Docker bypass ufw (Docker's iptables rules come first), so the gateway is reachable from the whole LAN, not only the proxy. That's acceptable because every request needs a valid token, but don't count on ufw to narrow it.

Proxy host in Nginx Proxy Manager:

| Setting | Value |
|---|---|
| Domain name | `<gateway-host>` |
| Scheme / forward host / port | `http` / `samu-gateway` (shared network) or the `GATEWAY_BIND` address / `8080` or the `GATEWAY_BIND` port |
| Websockets support | Off (not used) |
| Block common exploits | On |
| SSL | Request a certificate; Force SSL on; HTTP/2 on |
| Advanced | Nothing needed. The gateway sends `X-Accel-Buffering: no` on streams so nginx doesn't buffer them, and nginx's defaults (60 s read timeout, 1 MB body limit) fit. |

Forwarding every path is fine: the gateway returns 404 for anything but its route allowlist (`POST /v1/responses`, `POST /mcp`, `GET /connectors`, `PUT /credentials/{connector}`, `DELETE /credentials/{connector}`, `GET /grants`, `POST /grants`, `DELETE /grants/{grantId}`, `POST /connect/{connector}/start`, `POST /connect/{connector}/finish`, `GET /oauth/client-metadata.json`, `GET /healthz`; plan §2). Per-IP rate limiting, if wanted, belongs at the proxy; the gateway limits per token subject.

Check it from outside once it's up: `curl https://<gateway-host>/healthz` returns `{"status":"ok","version":"<version>"}`, and `curl -X POST https://<gateway-host>/v1/responses` returns 401.

## Operations

- **Debug logging** (raw upstream events in the body log; turns itself off after `DEBUG_DURATION`):
  ```sh
  docker compose kill -s SIGUSR2 gateway   # on; run again to turn it off early
  ```
- **Body logs:** hourly JSONL files in the `gateway-logs` volume (`/app/logs`), deleted after `LOG_BODY_RETENTION`.
- **Costs and budget:** the Bifrost dashboard. It asks for the admin login (`admin_username` and the password in `bifrost-admin.env`). It is never published by default; see `compose.admin.yaml` for temporary loopback access over an SSH tunnel.
- **Updates:** `docker compose pull && docker compose up -d` picks up the latest gateway, MCP and accounts images, and the summarizer's too when `COMPOSE_PROFILES` includes `summarizer` ("Enabling the summarizer"). Bifrost, Postgres and the Node base images are pinned; bump their tags in `compose.yaml` and the Dockerfiles deliberately.
- **Publishing** needs a `DOCKERHUB_TOKEN` secret in the GitHub repo (a Docker Hub access token for `mahasamuha` with read/write).
- **Image builds:** all four images build from the repo root, because each bundles `server-kit/` (code shared by the gateway, MCP, summarizer and accounts, linked in as a local dependency): `docker build -f gateway/Dockerfile .` (likewise `mcp/`, `summarizer/` and `accounts/`). Each `<unit>/Dockerfile.dockerignore` allowlists what the build may copy. `compose.build.yaml` and the workflow do this already; a change under `server-kit/` rebuilds every image, since the workflow builds all four on each push to `main`. The images mirror the repo layout (`/app/server-kit`, `/app/<unit>`), without server-kit's test helpers or declaration files.
- **MCP image contents:** the MCP image also bundles `capabilities/` and `skills/` from the repo root (it serves them as the `capability://index` resource). `CAPABILITIES_FILE` and `SKILLS_DIR` override the baked-in paths; an invalid manifest stops the server at startup.
- **Accounts backup:** the `accounts-db` volume holds every stored credential, encrypted. Back it up (for example `docker compose exec postgres pg_dump -U accounts accounts > accounts.sql`; the `accounts` role owns the database and its schemas, so it can dump everything, and the image's local socket login needs no password, then copy the dump off the host). Store `ACCOUNTS_MASTER_KEY` separately from those backups: the backups are useless without it, and if the key is lost every stored credential is lost with it. The accounts container applies schema migrations itself at startup; `docker compose down -v` deletes the database.

## Phase 4 migration (WP-2)

Moves the one existing person's key and budget from the Bifrost config into the accounts service. Phone behavior stays the same. The gateway and accounts must both be on the new images, so do this in one maintenance window; from `docker compose up` until the seed (step 4) the gateway answers 403 `no_model_access` for `/v1/responses` (spoken as "You don't have access…"), because the person has no stored Anthropic credential yet; it answers 503 only if accounts is down. The compose file also changes the network layout: the gateway leaves `llm` and reaches Bifrost only through the filter (`UPSTREAM_URL` is set in `compose.yaml`, not in `gateway.env`, so nothing to edit), which `docker compose up -d` creates. A gateway still pointing at `bifrost:8080` would no longer resolve it.

1. Create `local/bifrost-admin.env` from `bifrost-admin.env.example`. Add `BIFROST_ADMIN_USER` to `local/accounts.env` and the matching `governance.auth_config` block (`is_enabled`, `admin_username`, `admin_password: "env.BIFROST_ADMIN_PASSWORD"`) to `local/bifrost-config.json`, as in `bifrost/config.example.json`. Bifrost's dashboard now asks for this login.
2. In `local/gateway.env`, remove `UPSTREAM_VIRTUAL_KEY` and add `ACCOUNTS_GATEWAY_TOKEN` (the same value as in `accounts.env`). Set `LOG_BODY_SUBJECTS` to the owner's subject if you want bodies logged (otherwise none are).
3. `docker compose pull && docker compose up -d`. Bifrost restarts with auth on, and accounts is up. The gateway's request log has the owner's subject (the `subject` field of any recent request line); it is the value for `--sub`.
4. Seed. The virtual key's id is the `id` field of its entry under `governance.virtual_keys` in `local/bifrost-config.json` (`vk-phone` if the config came from the example), not its `name` or its `sk-bf-…` value; it isn't secret, and `jq -r '.governance.virtual_keys[].id' local/bifrost-config.json` prints it. Run the seed interactively; it asks for the two secrets (Anthropic key and the existing virtual key's value, from `bifrost.env`) with the input hidden:
   ```sh
   docker compose exec -it -e SEED_BIFROST_VIRTUAL_KEY_ID=<virtual-key-id> \
     accounts node dist/cli/seedOwner.js --sub <subject>
   ```
   Values can also come from the environment (`SEED_ANTHROPIC_API_KEY`, `SEED_BIFROST_VIRTUAL_KEY`), but only read them from a file, for example `-e SEED_ANTHROPIC_API_KEY="$(cat <file>)"`; don't type them on a command line or in an `export`, where shell history keeps them. When migrating, every value is already in a file on the server, so reading them all from there avoids pasting into the hidden prompts, which has aborted a seed (pasting a token answered the next prompt with an empty line; see `docs/phase4-notes.md`). Strip any quotes around the values in the files first:
   ```sh
   v() { grep -m1 "^$1=" "$2" | cut -d= -f2-; }
   docker compose exec -it -e SEED_BIFROST_VIRTUAL_KEY_ID=<virtual-key-id> \
     -e SEED_ANTHROPIC_API_KEY="$(v ANTHROPIC_API_KEY local/bifrost.env)" \
     -e SEED_BIFROST_VIRTUAL_KEY="$(v BIFROST_VIRTUAL_KEY local/bifrost.env)" \
     -e SEED_BRAVE_API_KEY="$(v BRAVE_API_KEY .env)" \
     -e SEED_PIRATE_WEATHER_API_KEY="$(v PIRATE_WEATHER_API_KEY .env)" \
     -e SEED_PLEX_TOKEN="$(v PLEX_TOKEN .env)" -e SEED_PLEX_URL="$(v PLEX_URL .env)" \
     -e SEED_PLEX_TLS_NAME="$(v PLEX_TLS_NAME .env)" -e SEED_PLEX_MUSIC_SECTION="$(v PLEX_MUSIC_SECTION .env)" \
     accounts node dist/cli/seedOwner.js --sub <subject>
   ```
   This does both migrations' seeds (WP-2 and WP-3 step 3) in one run. The values appear in the host's process list while it runs, as arguments to `docker`. The seed creates a new Bifrost provider key from the Anthropic key's literal value (the config-defined one is an env reference that goes away in step 6) and re-pins the existing virtual key to it through Bifrost's API, so a wrong virtual key id fails here, before anything is stored. It prints the new principal and credential ids, never a value. Rerunning reuses the provider key and only re-pins; to change the key value later, use `PUT /credentials/anthropic`. (The image has no pnpm; the command is the `seed:owner` script's `node` line.)
5. Check a phone round trip. Spend still accrues on the same virtual key in the Bifrost dashboard.
6. Take governance out of the Bifrost config: remove `providers.anthropic.keys`, `governance.virtual_keys` and `governance.budgets` from `local/bifrost-config.json` (keep `client` and `auth_config`), then remove `BIFROST_VIRTUAL_KEY` and `ANTHROPIC_API_KEY` from `bifrost.env`; the new provider key holds the literal key, so nothing needs them. `docker compose restart bifrost`. The rows stay in Bifrost's store (see `docs/phase4-notes.md`), now managed only by accounts; a config edit can no longer overwrite them. The old config-defined provider key stays in the store too, unused; delete it in the dashboard if you like. Another round trip confirms.

## Phase 4 migration (WP-3)

Moves the Brave, Pirate Weather and Plex keys from `deploy/.env` into accounts, and switches the MCP server to per-person keys. Do it after the WP-2 migration above, in one maintenance window: the gateway, MCP and accounts images change together, and until step 3 the owner has no web search, weather or music lookup (those tools only appear for a person with a stored credential).

1. Create `local/mcp.env` from `mcp.env.example`, with `ACCOUNTS_MCP_TOKEN` equal to the value in `accounts.env`. Optionally add `RATE_LIMIT_WRITE_PER_MINUTE` and `RATE_LIMIT_WRITE_BURST` to `local/gateway.env`. Nothing is needed for the internal token: accounts creates its signing keys itself.
2. `docker compose pull && docker compose up -d`. The new compose file no longer passes `BRAVE_API_KEY`, `PIRATE_WEATHER_API_KEY` or `PLEX_*` to MCP, so they have no effect from here on.
3. Import the keys as the owner's credentials with the seed's connectors-only mode. It asks for each value with the input hidden (blank skips one): `SEED_BRAVE_API_KEY`, `SEED_PIRATE_WEATHER_API_KEY`, and, for Plex, `SEED_PLEX_TOKEN` followed by `SEED_PLEX_URL`, `SEED_PLEX_TLS_NAME` and `SEED_PLEX_MUSIC_SECTION`. Copy each from the values still in `deploy/.env`; don't type them on a command line or in an `export`, where shell history keeps them. To take one from a file instead, use `-e SEED_BRAVE_API_KEY="$(cat <file>)"` with a file that holds only that value:
   ```sh
   docker compose exec -it accounts node dist/cli/seedOwner.js --sub <subject> --only connectors
   ```
   Rerunning replaces the stored values. It prints the principal id and which connectors it imported, never a value. Without `--only connectors` the seed also asks for the Anthropic values again (and re-pins), which a rerun doesn't need.
4. Check a phone round trip: search, weather and a music request all work, and `GET /connectors` (with a token) lists them as `own`. Then delete `BRAVE_API_KEY`, `PIRATE_WEATHER_API_KEY` and the `PLEX_*` lines from `deploy/.env`.

Changing a key later is `PUT /credentials/<connector>` (from the app's connections screen once WP-5 ships), and for `anthropic` replaces the value inside Bifrost's existing provider key.

Rotating the accounts master key: set the new key and version plus `ACCOUNTS_MASTER_KEY_PREVIOUS`, restart accounts, run `docker compose exec accounts node dist/cli/reencrypt.js` (it prints row counts only), then remove the previous key.

Other commands (same `docker compose exec accounts node dist/cli/<name>.js` form): `principalList.js` (ids, names, last seen; never subjects) and `principalName.js --id <id> --name <name>` (a display name, for people whose identity provider releases none).

## Phase 4 upgrade (WP-6, v0.7.0)

Adds OAuth connectors (Constellation first). No data migration by hand: accounts applies its schema migration at startup. Without these settings the connect calls answer 404, which the app shows as "That no longer exists".

1. In `local/gateway.env`, add `PUBLIC_BASE_URL=https://<gateway-host>`: the public gateway URL the phone uses. The gateway serves the OAuth client metadata document at `<base>/oauth/client-metadata.json`.
2. In `local/accounts.env`, set `PUBLIC_BASE_URL` to exactly the same value. It has been required since WP-1, so an older install may still hold the placeholder the earlier README allowed; the OAuth client id is built from it now. Uncomment `CONSTELLATION_MCP_URL=https://<constellation-host>/mcp`, using the exact URL Constellation's protected-resource metadata names as `resource`.
3. `docker compose pull && docker compose up -d`.
4. Check: `/healthz` reports the new version, `https://<gateway-host>/oauth/client-metadata.json` returns JSON from outside the LAN, and Connect on the phone's connections screen ends with the row showing Connected. The authorization server fetches the metadata document over the public path, and refuses a name that resolves to a private address (`docs/phase4-notes.md`), so don't split-DNS the gateway's name.

## Enabling the summarizer (optional)

Without it, the default, the stack runs as above. The summarizer produces summaries of file content for the MCP server's planned `files_search` and `files_summarize` tools (WP-7, not built yet): once those exist, `files_search` returns share-and-path links (file names) only, never file text, and `files_summarize` isn't offered without it. Until then the MCP server doesn't read `SUMMARIZER_URL` or call the summarizer, so enabling it only starts a service nothing calls. The `summarizer` compose service sits behind a profile, so `docker compose up -d` doesn't start it, and accounts starts without `ACCOUNTS_SUMMARIZER_TOKEN` (it logs at startup whether the summarizer caller is enabled; the summarizer logs `summarizer_not_enabled_at_accounts` once if accounts doesn't have it). Its networks are internal and each has one peer, so it can't reach MCP, the gateway or the internet.

To enable it:

1. Generate two tokens (`openssl rand -hex 32` each). Put the first as `ACCOUNTS_SUMMARIZER_TOKEN` in both `local/accounts.env` and `local/summarizer.env`, and the second as `SUMMARIZER_MCP_TOKEN` in both `local/summarizer.env` and `local/mcp.env`. Each must be at least 32 characters, and the three accounts tokens must differ from each other; the summarizer refuses to start if `SUMMARIZER_MCP_TOKEN` is shorter than 32 characters or equals `ACCOUNTS_SUMMARIZER_TOKEN`.
2. Set `SUMMARIZER_MODEL` in `local/summarizer.env`. It must be listed in `ALLOWED_MODELS` in `local/accounts.env`, or every summary is refused.
3. Set `SUMMARIZER_URL=http://summarizer:8080` in `local/mcp.env`.
4. Set `COMPOSE_PROFILES=summarizer` in `.env` (there is a commented line in `.env.example`), so `pull`, `up -d` and the other commands include the summarizer. Then `docker compose pull && docker compose up -d`; accounts and MCP restart to pick up their new variables.

To go back, unset the three variables above, remove `summarizer` from `COMPOSE_PROFILES`, run `docker compose up -d`, and stop the container with `docker compose --profile summarizer rm -sf summarizer` (a plain `rm` doesn't see services behind a profile).
