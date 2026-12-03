import { type ChildProcess, spawn } from "node:child_process";
import path from "node:path";
import { AUDIENCE, freePort, ISSUER, waitFor } from "@samu/server-kit/testing";

export interface RunningGateway {
  url: string;
  /** Everything the process wrote to stdout and stderr so far. */
  output(): string;
  signal(name: NodeJS.Signals): void;
  stop(): Promise<void>;
}

/**
 * Runs the real gateway entry point as a child process (it reads its config at import time).
 * The placeholder https issuer is redirected to `idpUrl` by the fetchRewrite preload.
 */
export async function startGateway(
  idpUrl: string,
  env: Record<string, string>,
): Promise<RunningGateway> {
  const port = await freePort();
  const root = path.dirname(new URL(import.meta.url).pathname);
  let output = "";
  const child: ChildProcess = spawn(
    process.execPath,
    [
      "--import",
      import.meta.resolve("@samu/server-kit/testing/fetch-rewrite"),
      path.join(root, "../src/index.js"),
    ],
    {
      env: {
        PATH: process.env.PATH ?? "",
        PORT: String(port),
        ISSUER_URL: ISSUER,
        JWKS_URL: `${ISSUER}jwks`,
        AUDIENCE,
        ACCOUNTS_GATEWAY_TOKEN: "gateway-token-test",
        PUBLIC_BASE_URL: "https://gateway.example.invalid",
        TEST_FETCH_FROM: ISSUER,
        TEST_FETCH_TO: `${idpUrl}/`,
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stdout?.on("data", (d: Buffer) => (output += d.toString()));
  child.stderr?.on("data", (d: Buffer) => (output += d.toString()));

  await waitFor(
    () => output.includes('"event":"listening"') || child.exitCode !== null,
  );
  if (child.exitCode !== null)
    throw new Error(`gateway exited at startup: ${output}`);
  return {
    url: `http://127.0.0.1:${port}`,
    output: () => output,
    signal: (s) => child.kill(s),
    stop: () => stopChild(child),
  };
}

function stopChild(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once("exit", () => resolve());
    child.kill("SIGKILL");
  });
}
