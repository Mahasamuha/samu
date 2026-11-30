import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import {
  exportJWK,
  generateKeyPair,
  type CryptoKey,
  type JWK,
  type KeyObject,
  SignJWT,
} from "jose";
import type { Config } from "../src/config.js";

export type Handler = (req: IncomingMessage, res: ServerResponse) => void;

export interface LocalServer {
  server: Server;
  url: string;
  close(): Promise<void>;
}

/** Starts an http server on 127.0.0.1 with an OS-assigned port. */
export async function listen(handler: Handler): Promise<LocalServer> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    server,
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export const ISSUER = "https://idp.example.invalid/application/o/samu/";
export const AUDIENCE = "samu-test-audience";

export type Key = CryptoKey | KeyObject;

export interface TestKey {
  kid: string;
  alg: string;
  privateKey: Key;
  jwk: JWK;
}

export async function makeKey(kid = "key-1", alg = "RS256"): Promise<TestKey> {
  const { privateKey, publicKey } = await generateKeyPair(alg, {
    extractable: true,
  });
  const jwk = { ...(await exportJWK(publicKey)), kid, alg, use: "sig" };
  return { kid, alg, privateKey, jwk };
}

export interface TokenOptions {
  iss?: string;
  aud?: string | string[] | null;
  sub?: string | null;
  exp?: number | string | null;
  nbf?: number;
}

/** Signs a token that is valid by default; each option overrides (or, with null, omits) a claim. */
export async function signToken(
  key: TestKey,
  options: TokenOptions = {},
): Promise<string> {
  const jwt = new SignJWT({}).setProtectedHeader({
    alg: key.alg,
    kid: key.kid,
  });
  jwt.setIssuer(options.iss ?? ISSUER);
  if (options.aud !== null) jwt.setAudience(options.aud ?? AUDIENCE);
  if (options.sub !== null) jwt.setSubject(options.sub ?? "user-1");
  if (options.exp !== null) jwt.setExpirationTime(options.exp ?? "5m");
  if (options.nbf !== undefined) jwt.setNotBefore(options.nbf);
  return jwt.sign(key.privateKey);
}

/** The slice of Config that TokenVerifier reads. */
export function verifierConfig(
  overrides: Partial<Pick<Config, "issuerUrl" | "jwksUrl" | "audience">> = {},
): Pick<Config, "issuerUrl" | "jwksUrl" | "audience"> {
  return {
    issuerUrl: ISSUER,
    jwksUrl: undefined,
    audience: AUDIENCE,
    ...overrides,
  };
}

/** Serves a JWKS at /jwks and counts requests; `keys` can be changed between requests. */
export async function jwksServer(
  keys: TestKey[],
): Promise<LocalServer & { hits: () => number; keys: TestKey[] }> {
  let hits = 0;
  const state = { keys };
  const local = await listen((_req, res) => {
    hits++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ keys: state.keys.map((k) => k.jwk) }));
  });
  return Object.assign(local, { hits: () => hits, keys: state.keys });
}

/**
 * Redirects in-process fetches whose URL starts with `from` to `to` (the placeholder https origin to a local http
 * server). Returns a function that restores the original fetch.
 */
export function rewriteFetch(from: string, to: string): () => void {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const target =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    return realFetch(
      target.startsWith(from) ? to + target.slice(from.length) : input,
      init,
    );
  };
  return () => {
    globalThis.fetch = realFetch;
  };
}
