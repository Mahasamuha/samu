#!/bin/sh
# Runs once, on an empty data volume (the image's entrypoint skips init scripts when the volume already has a
# database). The container's superuser is `postgres` (password: the postgres-admin-password secret). This creates
# the login the accounts service uses: no superuser, no CREATEDB, no CREATEROLE, owner of its own database so it
# can run its migrations (including CREATE SCHEMA drizzle). psql reads its password from the postgres-password
# secret itself (backquote, trailing newline removed) and quotes it as a literal, so it never lands in a command
# line or the environment.
set -eu

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<'SQL'
\set accounts_password `cat /run/secrets/postgres-password`
CREATE ROLE "accounts" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'accounts_password';
CREATE DATABASE "accounts" OWNER "accounts";
SQL
