import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { HttpError } from "@samu/server-kit";
import {
  captureLogs,
  makeKey,
  signInternalToken,
} from "@samu/server-kit/testing";
import {
  accountsDeps,
  notEnabledReporter,
  summarizerVirtualKeys,
} from "../src/virtualKey.js";
import { initOf, urlOf } from "./helpers.js";

function setup(answer: () => Response) {
  const seen: Array<{ url: string; headers: Record<string, string> }> = [];
  const keys = summarizerVirtualKeys(
    {
      baseUrl: "http://accounts.invalid",
      serviceToken: "service-token",
      fetchFn: (input, init) => {
        seen.push({ url: urlOf(input), headers: initOf(init).headers });
        return Promise.resolve(answer());
      },
    },
    notEnabledReporter(),
  );
  return { keys, seen };
}

const notEnabledLines = (logs: string[]) =>
  logs.filter((line) => line.includes("summarizer_not_enabled_at_accounts"));

// The cache itself is tested in server-kit; these check the summarizer's wiring.
describe("summarizerVirtualKeys", () => {
  test("asks accounts' summarizer route with both tokens", async () => {
    const { keys, seen } = setup(() =>
      Response.json({ virtualKey: "sk-bf-t" }),
    );
    assert.equal(await keys.get("a", "Bearer internal"), "sk-bf-t");
    assert.equal(
      seen[0]?.url,
      "http://accounts.invalid/internal/summarizer/virtual-key",
    );
    assert.equal(seen[0]?.headers["x-samu-service-token"], "service-token");
    assert.equal(seen[0]?.headers.authorization, "Bearer internal");
  });

  test("a 404 from accounts is 503 accounts_unavailable, logged once per process", async () => {
    const logs = captureLogs();
    const { keys } = setup(() => new Response("{}", { status: 404 }));
    for (let i = 0; i < 3; i++)
      await assert.rejects(
        keys.get("a", "Bearer t"),
        (e) =>
          e instanceof HttpError &&
          e.status === 503 &&
          e.reason === "accounts_unavailable",
      );
    assert.equal(notEnabledLines(logs).length, 1);
  });

  test("other statuses don't log the not-enabled line", async () => {
    const logs = captureLogs();
    const { keys } = setup(() => new Response("{}", { status: 500 }));
    await assert.rejects(keys.get("a", "Bearer t"));
    assert.equal(notEnabledLines(logs).length, 0);
  });
});

describe("accountsDeps against an accounts without the summarizer caller", () => {
  const DAY = 86_400_000;

  /** A fake accounts: signing keys answer `signingKeys`, the virtual-key route `virtualKey`. */
  async function accounts(
    signingKeys: (key: Awaited<ReturnType<typeof makeKey>>) => Response,
    virtualKey: () => Response,
  ) {
    const key = await makeKey("k1", "EdDSA");
    const deps = accountsDeps({
      baseUrl: "http://accounts.invalid",
      serviceToken: "service-token",
      fetchFn: (input) =>
        Promise.resolve(
          urlOf(input).endsWith("/internal/signing-keys")
            ? signingKeys(key)
            : virtualKey(),
        ),
    });
    const token = `Bearer ${await signInternalToken(key)}`;
    return { deps, token };
  }

  const keysOk = (key: Awaited<ReturnType<typeof makeKey>>) =>
    Response.json({
      keys: [
        {
          ...key.jwk,
          notBefore: new Date(Date.now() - DAY).toISOString(),
          expiresAt: new Date(Date.now() + DAY).toISOString(),
        },
      ],
    });
  const notFound = () => new Response("{}", { status: 404 });
  const unavailable = (e: unknown) =>
    e instanceof HttpError &&
    e.status === 503 &&
    e.reason === "accounts_unavailable";

  test("a 404 on the signing keys is 503, and the diagnostic fires once", async () => {
    const logs = captureLogs();
    const { deps, token } = await accounts(notFound, notFound);
    for (let i = 0; i < 3; i++)
      await assert.rejects(deps.verifier.verify(token), unavailable);
    assert.equal(notEnabledLines(logs).length, 1);
  });

  test("a 404 on the virtual-key route is 503, and the diagnostic fires once", async () => {
    const logs = captureLogs();
    const { deps, token } = await accounts(keysOk, notFound);
    const { subject } = await deps.verifier.verify(token);
    for (let i = 0; i < 3; i++)
      await assert.rejects(deps.virtualKeys.get(subject, token), unavailable);
    assert.equal(notEnabledLines(logs).length, 1);
  });

  test("a 404 on both routes still logs exactly once", async () => {
    const logs = captureLogs();
    const key = await makeKey("k1", "EdDSA");
    let signingKeysUp = true;
    const deps = accountsDeps({
      baseUrl: "http://accounts.invalid",
      serviceToken: "service-token",
      fetchFn: (input) =>
        Promise.resolve(
          urlOf(input).endsWith("/internal/signing-keys") && signingKeysUp
            ? keysOk(key)
            : notFound(),
        ),
    });
    const token = `Bearer ${await signInternalToken(key)}`;
    const { subject } = await deps.verifier.verify(token);
    await assert.rejects(deps.virtualKeys.get(subject, token), unavailable);
    signingKeysUp = false;
    // A fresh unknown kid forces a refetch, which now 404s as well.
    const other = await makeKey("k2", "EdDSA");
    await assert.rejects(
      deps.verifier.verify(`Bearer ${await signInternalToken(other)}`),
    );
    assert.equal(notEnabledLines(logs).length, 1);
  });
});
