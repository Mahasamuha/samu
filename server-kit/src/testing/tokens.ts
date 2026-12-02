import {
  exportJWK,
  generateKeyPair,
  type CryptoKey,
  type JWK,
  type KeyObject,
  SignJWT,
} from "jose";
import { listen, type LocalServer } from "./server.js";

export const ISSUER = "https://idp.example.invalid/application/o/samu/";
export const AUDIENCE = "samu-test-audience";

export type Key = CryptoKey | KeyObject;

export interface TestKey {
  kid: string;
  alg: string;
  privateKey: Key;
  jwk: JWK;
}

/** A fresh signing key and its public JWK. */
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

export interface InternalTokenOptions {
  iss?: string;
  aud?: string | string[];
  sub?: string;
  /** Seconds since the epoch; default is `iat` + 60. */
  exp?: number;
  /** Seconds since the epoch; default is now. */
  iat?: number;
}

/** Signs an internal token as accounts would (docs/phase4-api.md §3.3); each option overrides a claim. Use an EdDSA `makeKey`. */
export async function signInternalToken(
  key: TestKey,
  options: InternalTokenOptions = {},
): Promise<string> {
  const iat = options.iat ?? Math.floor(Date.now() / 1000);
  return new SignJWT({})
    .setProtectedHeader({ alg: key.alg, kid: key.kid })
    .setIssuer(options.iss ?? "samu-accounts")
    .setAudience(options.aud ?? "samu-internal")
    .setSubject(options.sub ?? "user-1")
    .setIssuedAt(iat)
    .setExpirationTime(options.exp ?? iat + 60)
    .sign(key.privateKey);
}
