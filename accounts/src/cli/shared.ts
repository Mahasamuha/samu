import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { loadConfig, type Config } from "../config.js";
import { KeyRing } from "../crypto.js";
import { Accounts } from "../db/index.js";
import { DrizzleStore } from "../db/store.js";

/** Config, database pool and store for a one-shot command. Migrations are the running service's job. */
export function openStore(): {
  config: Config;
  accounts: Accounts;
  store: DrizzleStore;
} {
  const config = loadConfig();
  const accounts = new Accounts(config.database);
  const store = new DrizzleStore(
    accounts.db,
    new KeyRing(config.masterKey, config.previousMasterKey),
  );
  return { config, accounts, store };
}

/**
 * Parses `--name value` options. A leading `--` is dropped first, since `pnpm run script -- --x` passes it on.
 * @throws Error on unknown options, so a typo never silently runs with a default.
 */
export function parseOptions<const T extends readonly string[]>(
  argv: readonly string[],
  names: T,
): Record<T[number], string | undefined> {
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  const { values } = parseArgs({
    args: [...args],
    options: Object.fromEntries(
      names.map((name) => [name, { type: "string" as const }]),
    ),
    strict: true,
  });
  return Object.fromEntries(
    names.map((name) => [name, values[name]]),
  ) as Record<T[number], string | undefined>;
}

/**
 * Returns the env var if set, otherwise asks on the terminal (input hidden when `secret`).
 * Values never come from arguments, so they stay out of shell history.
 * @throws Error when the variable is unset and there is no terminal to ask on.
 */
export async function envOrPrompt(
  env: NodeJS.ProcessEnv,
  name: string,
  secret: boolean,
): Promise<string> {
  const fromEnv = env[name];
  if (fromEnv) return fromEnv;
  if (!process.stdin.isTTY)
    throw new Error(`${name} is not set and there is no terminal to ask on`);
  const answer = await ask(`${name}: `, secret);
  if (answer === "") throw new Error(`${name} is required`);
  return answer;
}

/**
 * Like `envOrPrompt` for a value that may be left out: returns the env value, else asks on the terminal (blank to
 * skip), else undefined when there is no terminal.
 */
export async function optionalEnvOrPrompt(
  env: NodeJS.ProcessEnv,
  name: string,
  secret: boolean,
): Promise<string | undefined> {
  const fromEnv = env[name];
  if (fromEnv) return fromEnv;
  if (!process.stdin.isTTY) return undefined;
  const answer = await ask(`${name} (blank to skip): `, secret);
  return answer === "" ? undefined : answer;
}

async function ask(question: string, hidden: boolean): Promise<string> {
  const output = new Writable({
    write(chunk, _encoding, callback) {
      if (!hidden) process.stderr.write(chunk as Buffer);
      callback();
    },
  });
  process.stderr.write(question);
  const rl = createInterface({
    input: process.stdin,
    output,
    terminal: true,
  });
  const answer = await new Promise<string>((resolve) =>
    rl.question("", resolve),
  );
  rl.close();
  process.stderr.write("\n");
  return answer.trim();
}

/** Runs a command's main function, printing a failure's message (never a stack, which could hold values) and exiting 1. */
export async function runCommand(
  main: () => Promise<void>,
  closeStore: () => Promise<void>,
): Promise<void> {
  try {
    await main();
  } catch (e) {
    console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  } finally {
    await closeStore();
  }
}
