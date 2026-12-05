import { ConfigError } from "./errors.js";

/**
 * Environment readers shared by the units' `loadConfig`. Each takes the env object and the variable name, and throws
 * a ConfigError naming the variable.
 */

/** The variable's value; unset or empty is an error. */
export function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new ConfigError(`${name} is required`);
  return value;
}

/** The shortest accepted service token (docs/phase4-api.md §3). */
export const MIN_SERVICE_TOKEN_LENGTH = 32;

/** A required service token of at least MIN_SERVICE_TOKEN_LENGTH characters. The error never contains the value. */
export function requiredServiceToken(
  env: NodeJS.ProcessEnv,
  name: string,
): string {
  const value = required(env, name);
  if (value.length < MIN_SERVICE_TOKEN_LENGTH)
    throw new ConfigError(
      `${name} must be at least ${MIN_SERVICE_TOKEN_LENGTH} characters`,
    );
  return value;
}

/** A required, parseable URL, returned as written. */
export function url(env: NodeJS.ProcessEnv, name: string): string {
  const value = required(env, name);
  if (!URL.canParse(value)) throw new ConfigError(`${name} is not a valid URL`);
  return value;
}

/** Signing keys and public/user-facing URLs must be https. Upstream URLs stay http on the private network. */
export function httpsUrl(env: NodeJS.ProcessEnv, name: string): string {
  const value = url(env, name);
  if (new URL(value).protocol !== "https:")
    throw new ConfigError(`${name} must be an https URL`);
  return value;
}

/** Drops trailing slashes, so a base URL can be joined with a path that starts with one. */
export function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

/** A non-negative integer; unset or empty gives `fallback`. */
export function integer(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0)
    throw new ConfigError(`${name} must be a non-negative integer`);
  return value;
}

/** An integer of at least 1; unset or empty gives `fallback`. */
export function positiveInteger(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
): number {
  const value = integer(env, name, fallback);
  if (value < 1) throw new ConfigError(`${name} must be a positive integer`);
  return value;
}

/** A required number greater than zero. */
export function positiveNumber(env: NodeJS.ProcessEnv, name: string): number {
  const value = Number(required(env, name));
  if (!Number.isFinite(value) || value <= 0)
    throw new ConfigError(`${name} must be a positive number`);
  return value;
}

/** A required comma-separated list with blanks dropped; at least one entry. */
export function list(env: NodeJS.ProcessEnv, name: string): string[] {
  const items = required(env, name)
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");
  if (items.length === 0)
    throw new ConfigError(`${name} must list at least one entry`);
  return items;
}

const DURATION_UNITS_MS = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
} as const;

/** Parses "0", "90s", "30m", "24h", "7d" into milliseconds; unset or empty gives `fallback`. */
export function duration(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: string,
): number {
  const raw = env[name] || fallback;
  if (raw === "0") return 0;
  const match = /^(\d+)([smhd])$/.exec(raw);
  if (!match)
    throw new ConfigError(`${name} must look like 30m, 24h or 7d (or 0)`);
  return (
    Number(match[1]) *
    DURATION_UNITS_MS[match[2] as keyof typeof DURATION_UNITS_MS]
  );
}
