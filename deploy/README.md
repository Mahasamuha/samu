# Deploy: auth gateway + Bifrost + MCP server + accounts

Six containers on private networks: `llm-edge` (gateway, Bifrost filter), `llm` (Bifrost, Bifrost filter, accounts), `tools` (gateway, MCP), `control` (gateway, accounts), `resolve` (MCP, accounts) and `db` (accounts, Postgres; no outbound access). The gateway is not on `llm`: its only path to Bifrost is the filter, a pinned unprivileged nginx that forwards `POST /v1/responses` and answers 404 to everything else, so even a compromised gateway can't reach Bifrost's admin API (virtual keys, provider keys). Only accounts, with its admin credentials, reaches that API. The MCP server can reach accounts but never Bifrost or Postgres; only accounts reaches Postgres. Only the gateway publishes a port, and only to the address in `GATEWAY_BIND` (loopback by default), so the reverse proxy is its only way in. Everything else publishes nothing, and every container runs with a read-only root filesystem, no capabilities and `no-new-privileges` (Postgres keeps the few capabilities its entrypoint needs). The accounts service creates and pins each person's Bifrost virtual key; the gateway asks it for the key on every `/v1/responses` (cached for a minute), so no virtual key needs to live in an env file.

```
phone ──HTTPS──▶ reverse proxy ──▶ gateway (:8080 in container) ──┬─ /v1/responses ─▶ bifrost-filter:8080 ─▶ bifrost:8080 ──▶ Anthropic
                                                                   └─ /mcp ─────────▶ mcp:8080 ─────────────▶ Brave Search API
```

Before each `/v1/responses` the gateway gets the person's virtual key from `accounts:8080`; accounts talks to `bifrost:8080` directly for the management API.

## Files

| Tracked | Real copy (gitignored) | Contents |
|---|---|---|
| `.env.example` | `.env` | `GATEWAY_BIND` (host address and port for the reverse proxy), `BRAVE_API_KEY` (the MCP server's web search), `PIRATE_WEATHER_API_KEY` (optional: the server's weather), `PLEX_*` (optional: the music lookup) |
| `gateway.env.example` | `local/gateway.env` | Issuer, audience, accounts service token, rate limits, body-log retention and the subjects whose bodies are logged |
| `accounts.env.example` | `local/accounts.env` | Master encryption key, per-caller service tokens, issuer and audience, Bifrost admin URL, default budget and model allowlist, optionally `DATABASE_POOL_MAX` (connections to Postgres, default 10; lookups hold one while they call Bifrost) |
| (none; generated) | `local/postgres-password` | Database password, one line. A compose secret shared by Postgres and accounts |
| `bifrost.env.example` | `local/bifrost.env` | Anthropic API key, virtual key (only while the config still defines them; see the phase 4 migration) |
| `bifrost-admin.env.example` | `local/bifrost-admin.env` | Bifrost admin password. Loaded by both Bifrost and accounts |
| `bifrost/config.example.json` | `local/bifrost-config.json` | Bifrost config: provider key, virtual key name, model allowlist, budget |
| `bifrost-filter/nginx.conf` | (none; used as is) | The Bifrost filter's route allowlist. Nothing environment-specific in it, so there is no local copy |

The optional `PLEX_*` settings enable `music_find`, which the phone's `play_music` calls privately to get the exact names in your Plex music library. Get the token through plex.tv's PIN flow: it creates a "Samu" device in your account that you can revoke at any time. The MCP container must be able to reach the Plex server's LAN address; use its IP in `PLEX_URL`, since containers can't resolve `.local` (mDNS) names. Plex's certificate is issued for a `*.plex.direct` name, not the LAN address, so set `PLEX_TLS_NAME` to that name; the certificate is still fully verified.

Secrets stay in the env files, except the database password, which is a compose secret file. The Bifrost config refers to them as `env.ANTHROPIC_API_KEY`, `env.BIFROST_VIRTUAL_KEY` and `env.BIFROST_ADMIN_PASSWORD`.

Compose bind-mounts a secret file with its host permissions, and the two containers read it as different users (Postgres as `postgres`, accounts as `node`), so the file must be world-readable (`chmod 644`). Protect it on the host with the directory instead: `chmod 700 local`.

## Setup

1. Copy each example to its real location and fill in the placeholders. Generate the Bifrost admin password (`openssl rand -hex 24`), the accounts master key (`openssl rand -base64 32`), the database password (`openssl rand -hex 24 > local/postgres-password`) and the service tokens (`openssl rand -hex 32` each; the gateway's goes in both `gateway.env` and `accounts.env`). Use the same admin user name in `accounts.env` (`BIFROST_ADMIN_USER`) and in the Bifrost config (`admin_username`).
2. In `local/bifrost-config.json`, set the admin user name. A new install needs neither `providers.anthropic.keys` nor `governance.virtual_keys`/`budgets` there: people's keys are added through accounts (their Anthropic key and budget come with the credential and `DEFAULT_BUDGET_USD`). It does need the provider itself, as `"providers": {"anthropic": {"keys": []}}`: on a Bifrost with no `anthropic` provider, creating a provider key or a virtual key fails (`docs/phase4-notes.md`). Only an existing install that still defines them follows the migration below.
3. Set a spend limit on the Anthropic Console workspace too, as a backstop.
4. Start the stack. The gateway, MCP and accounts images come from Docker Hub (`mahasamuha/samu-gateway`, `mahasamuha/samu-mcp`, `mahasamuha/samu-accounts`), published by `.github/workflows/images.yml` on every push to `main`; only the `deploy/` directory is needed on the server:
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

Forwarding every path is fine: the gateway returns 404 for anything but its route allowlist (`POST /v1/responses`, `POST /mcp`, `GET /healthz`; plan §2). Per-IP rate limiting, if wanted, belongs at the proxy; the gateway limits per token subject.

Check it from outside once it's up: `curl https://<gateway-host>/healthz` returns `{"status":"ok"}`, and `curl -X POST https://<gateway-host>/v1/responses` returns 401.

## Operations

- **Debug logging** (raw upstream events in the body log; turns itself off after `DEBUG_DURATION`):
  ```sh
  docker compose kill -s SIGUSR2 gateway   # on; run again to turn it off early
  ```
- **Body logs:** hourly JSONL files in the `gateway-logs` volume (`/app/logs`), deleted after `LOG_BODY_RETENTION`.
- **Costs and budget:** the Bifrost dashboard. It asks for the admin login (`admin_username` and the password in `bifrost-admin.env`). It is never published by default; see `compose.admin.yaml` for temporary loopback access over an SSH tunnel.
- **Updates:** `docker compose pull && docker compose up -d` picks up the latest gateway, MCP and accounts images. Bifrost, Postgres and the Node base images are pinned; bump their tags in `compose.yaml` and the Dockerfiles deliberately.
- **Publishing** needs a `DOCKERHUB_TOKEN` secret in the GitHub repo (a Docker Hub access token for `mahasamuha` with read/write).
- **Image builds:** all three images build from the repo root, because each bundles `server-kit/` (code shared by the gateway, MCP and accounts, linked in as a local dependency): `docker build -f gateway/Dockerfile .` (likewise `mcp/` and `accounts/`). Each `<unit>/Dockerfile.dockerignore` allowlists what the build may copy. `compose.build.yaml` and the workflow do this already; a change under `server-kit/` rebuilds every image, since the workflow builds all three on each push to `main`. The images mirror the repo layout (`/app/server-kit`, `/app/<unit>`), without server-kit's test helpers or declaration files.
- **MCP image contents:** the MCP image also bundles `capabilities/` and `skills/` from the repo root (it serves them as the `capability://index` resource). `CAPABILITIES_FILE` and `SKILLS_DIR` override the baked-in paths; an invalid manifest stops the server at startup.
- **Accounts backup:** the `accounts-db` volume holds every stored credential, encrypted. Back it up (for example `docker compose exec postgres pg_dump -U accounts accounts > accounts.sql`, then copy the dump off the host). Store `ACCOUNTS_MASTER_KEY` separately from those backups: the backups are useless without it, and if the key is lost every stored credential is lost with it. The accounts container applies schema migrations itself at startup; `docker compose down -v` deletes the database.

## Phase 4 migration (WP-2)

Moves the one existing person's key and budget from the Bifrost config into the accounts service. Phone behavior stays the same. The gateway and accounts must both be on the new images, so do this in one maintenance window; until step 5 the gateway answers 503 for `/v1/responses`. The compose file also changes the network layout: the gateway leaves `llm` and reaches Bifrost only through the filter (`UPSTREAM_URL` is set in `compose.yaml`, not in `gateway.env`, so nothing to edit), which `docker compose up -d` creates. A gateway still pointing at `bifrost:8080` would no longer resolve it.

1. Create `local/bifrost-admin.env` from `bifrost-admin.env.example`. Add `BIFROST_ADMIN_USER` to `local/accounts.env` and the matching `governance.auth_config` block (`is_enabled`, `admin_username`, `admin_password: "env.BIFROST_ADMIN_PASSWORD"`) to `local/bifrost-config.json`, as in `bifrost/config.example.json`. Bifrost's dashboard now asks for this login.
2. In `local/gateway.env`, remove `UPSTREAM_VIRTUAL_KEY` and add `ACCOUNTS_GATEWAY_TOKEN` (the same value as in `accounts.env`). Set `LOG_BODY_SUBJECTS` to the owner's subject if you want bodies logged (otherwise none are).
3. `docker compose pull && docker compose up -d`. Bifrost restarts with auth on, and accounts is up. The gateway's request log has the owner's subject (the `subject` field of any recent request line); it is the value for `--sub`.
4. Seed. Run it interactively; it asks for the two secrets (Anthropic key and the existing virtual key's value, from `bifrost.env`) with the input hidden. The virtual key's id is the `id` in `governance.virtual_keys` in the Bifrost config, and isn't secret:
   ```sh
   docker compose exec -it -e SEED_BIFROST_VIRTUAL_KEY_ID=<virtual-key-id> \
     accounts node dist/cli/seedOwner.js --sub <subject>
   ```
   Values can also come from the environment (`SEED_ANTHROPIC_API_KEY`, `SEED_BIFROST_VIRTUAL_KEY`), but only read them from a file, for example `-e SEED_ANTHROPIC_API_KEY="$(cat <file>)"`; don't type them on a command line or in an `export`, where shell history keeps them. The seed creates a new Bifrost provider key from the Anthropic key's literal value (the config-defined one is an env reference that goes away in step 6) and re-pins the existing virtual key to it through Bifrost's API, so a wrong virtual key id fails here, before anything is stored. It prints the new principal and credential ids, never a value. Rerunning reuses the provider key and only re-pins; to change the key value later, use `PUT /credentials/anthropic`. (The image has no pnpm; the command is the `seed:owner` script's `node` line.)
5. Check a phone round trip. Spend still accrues on the same virtual key in the Bifrost dashboard.
6. Take governance out of the Bifrost config: remove `providers.anthropic.keys`, `governance.virtual_keys` and `governance.budgets` from `local/bifrost-config.json` (keep `client` and `auth_config`), then remove `BIFROST_VIRTUAL_KEY` and `ANTHROPIC_API_KEY` from `bifrost.env`; the new provider key holds the literal key, so nothing needs them. `docker compose restart bifrost`. The rows stay in Bifrost's store (see `docs/phase4-notes.md`), now managed only by accounts; a config edit can no longer overwrite them. The old config-defined provider key stays in the store too, unused; delete it in the dashboard if you like. Another round trip confirms.

Other commands (same `docker compose exec accounts node dist/cli/<name>.js` form): `principalList.js` (ids, names, last seen; never subjects) and `principalName.js --id <id> --name <name>` (a display name, for people whose identity provider releases none).
