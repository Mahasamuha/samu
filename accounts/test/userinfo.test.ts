import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { OidcDiscovery } from "@samu/server-kit";
import { cleanDisplayName, ProfileFetcher } from "../src/userinfo.js";

const ISSUER = "https://idp.example.invalid/application/o/samu/";
const NOW = new Date("2026-11-30T12:00:00Z");

interface Record_ {
  principalId: string;
  name: string | null;
  checkedAt: Date;
}

function setup(
  userinfo: () => Response | Error,
  discovery: () => Response = () =>
    Response.json({
      issuer: ISSUER,
      userinfo_endpoint: "https://idp.example.invalid/userinfo/",
    }),
) {
  const recorded: Record_[] = [];
  const requests: Array<{ url: string; authorization?: string }> = [];
  const fetcher = new ProfileFetcher({
    issuerUrl: ISSUER,
    now: () => NOW,
    store: {
      recordProfileCheck: (principalId, name, checkedAt) => {
        recorded.push({ principalId, name, checkedAt });
        return Promise.resolve();
      },
    },
    fetchFn: (input, init) => {
      const url = input instanceof Request ? input.url : input.toString();
      requests.push({
        url,
        authorization: (init?.headers as Record<string, string> | undefined)
          ?.authorization,
      });
      if (url.endsWith("/.well-known/openid-configuration"))
        return Promise.resolve(discovery());
      const result = userinfo();
      return result instanceof Error
        ? Promise.reject(result)
        : Promise.resolve(result);
    },
  });
  return { fetcher, recorded, requests };
}

describe("ProfileFetcher", () => {
  test("stores the name from userinfo and nothing else", async () => {
    const { fetcher, recorded, requests } = setup(() =>
      Response.json({ name: "  Ada Lovelace ", email: "ada@example.invalid" }),
    );
    await fetcher.refresh("p1", "Bearer user-token");
    assert.deepEqual(recorded, [
      { principalId: "p1", name: "Ada Lovelace", checkedAt: NOW },
    ]);
    assert.equal(requests[0]?.url, `${ISSUER}.well-known/openid-configuration`);
    assert.equal(requests[1]?.url, "https://idp.example.invalid/userinfo/");
    assert.equal(requests[1]?.authorization, "Bearer user-token");
  });

  test("a missing or empty name still records the check, with no name", async () => {
    for (const body of [{}, { name: "" }, { name: "   " }, { name: 5 }]) {
      const { fetcher, recorded } = setup(() => Response.json(body));
      await fetcher.refresh("p1", "Bearer t");
      assert.deepEqual(recorded, [
        { principalId: "p1", name: null, checkedAt: NOW },
      ]);
    }
  });

  test("failures are recorded as checks and logged without the token", async () => {
    const lines: string[] = [];
    const original = console.log;
    console.log = (line: string) => void lines.push(line);
    try {
      for (const userinfo of [
        () => new Response(null, { status: 401 }),
        () => new TypeError("fetch failed: Bearer secret-user-token"),
        () => new Response("not json", { status: 200 }),
      ]) {
        const { fetcher, recorded } = setup(userinfo);
        await fetcher.refresh("p1", "Bearer secret-user-token");
        assert.deepEqual(recorded, [
          { principalId: "p1", name: null, checkedAt: NOW },
        ]);
      }
    } finally {
      console.log = original;
    }
    assert.ok(lines.some((l) => l.includes("userinfo_failed")));
    assert.ok(!lines.join("").includes("secret-user-token"));
  });

  test("discovery is cached after success and retried after failure", async () => {
    let up = false;
    const { fetcher, requests } = setup(
      () => Response.json({ name: "A" }),
      () =>
        up
          ? Response.json({
              issuer: ISSUER,
              userinfo_endpoint: "https://idp.example.invalid/userinfo/",
            })
          : new Response(null, { status: 503 }),
    );
    const discoveries = () =>
      requests.filter((r) => r.url.endsWith("openid-configuration")).length;
    await fetcher.refresh("p1", "Bearer t");
    assert.equal(discoveries(), 1);
    await fetcher.refresh("p1", "Bearer t");
    assert.equal(discoveries(), 2, "a failed discovery is tried again");
    up = true;
    await fetcher.refresh("p1", "Bearer t");
    await fetcher.refresh("p1", "Bearer t");
    assert.equal(discoveries(), 3, "a good one is kept");
  });

  test("discovery with a different issuer or a non-https userinfo endpoint is refused", async () => {
    for (const document of [
      {
        issuer: "https://other.example.invalid/",
        userinfo_endpoint: "https://x.invalid/u",
      },
      {
        issuer: ISSUER,
        userinfo_endpoint: "http://idp.example.invalid/userinfo",
      },
      { issuer: ISSUER },
    ]) {
      const { fetcher, recorded, requests } = setup(
        () => Response.json({ name: "A" }),
        () => Response.json(document),
      );
      await fetcher.refresh("p1", "Bearer t");
      assert.equal(recorded[0]?.name, null);
      assert.ok(
        !requests.some((r) => r.url.includes("userinfo")),
        "the token was not sent anywhere",
      );
    }
  });

  test("a shared OidcDiscovery means one discovery fetch for the verifier and userinfo", async () => {
    let discoveries = 0;
    const fetchFn: typeof fetch = (input) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.endsWith("openid-configuration")) {
        discoveries++;
        return Promise.resolve(
          Response.json({
            issuer: ISSUER,
            jwks_uri: "https://idp.example.invalid/keys",
            userinfo_endpoint: "https://idp.example.invalid/userinfo/",
          }),
        );
      }
      return Promise.resolve(Response.json({ name: "A" }));
    };
    const discovery = new OidcDiscovery({ issuerUrl: ISSUER, fetchFn });
    const fetcher = new ProfileFetcher({
      issuerUrl: ISSUER,
      discovery,
      fetchFn,
      store: { recordProfileCheck: () => Promise.resolve() },
    });
    await discovery.jwksUri();
    await fetcher.refresh("p1", "Bearer t");
    assert.equal(discoveries, 1);
  });

  test("refreshIfStale skips fresh checks and refreshes missing or day-old ones, once at a time", async () => {
    const { fetcher, recorded } = setup(() => Response.json({ name: "A" }));
    const settle = () => new Promise((r) => setTimeout(r, 20));

    fetcher.refreshIfStale(
      {
        id: "fresh",
        profileCheckedAt: new Date(NOW.getTime() - 23 * 3_600_000),
      },
      "Bearer t",
    );
    await settle();
    assert.equal(recorded.length, 0);

    fetcher.refreshIfStale({ id: "never", profileCheckedAt: null }, "Bearer t");
    fetcher.refreshIfStale({ id: "never", profileCheckedAt: null }, "Bearer t");
    await settle();
    assert.equal(recorded.filter((r) => r.principalId === "never").length, 1);

    fetcher.refreshIfStale(
      { id: "old", profileCheckedAt: new Date(NOW.getTime() - 25 * 3_600_000) },
      "Bearer t",
    );
    await settle();
    assert.equal(recorded.filter((r) => r.principalId === "old").length, 1);
  });

  test("refreshIfStale returns at once and never throws, even if the store fails", () => {
    const fetcher = new ProfileFetcher({
      issuerUrl: ISSUER,
      store: { recordProfileCheck: () => Promise.reject(new Error("db down")) },
      fetchFn: () => new Promise(() => {}),
    });
    fetcher.refreshIfStale({ id: "p", profileCheckedAt: null }, "Bearer t");
  });
});

describe("cleanDisplayName", () => {
  test("trims and collapses whitespace runs, tabs and newlines to one space", () => {
    assert.equal(cleanDisplayName("  Ada \t\n  Lovelace "), "Ada Lovelace");
  });

  test("strips control and format characters", () => {
    assert.equal(cleanDisplayName("Ada\u0000 Love\u200Blace"), "Ada Lovelace");
    assert.equal(cleanDisplayName("\u202EAda\u202C"), "Ada");
    assert.equal(cleanDisplayName("A\u0007da"), "Ada");
  });

  test("a name with nothing left is null", () => {
    for (const raw of ["", "   ", "\u200B\u202E", "\n\t"])
      assert.equal(cleanDisplayName(raw), null);
  });

  test("caps the length without splitting a character or leaving trailing space", () => {
    assert.equal(cleanDisplayName("x".repeat(500))?.length, 200);
    assert.equal(cleanDisplayName(`${"x".repeat(199)} y`), "x".repeat(199));
    const emoji = cleanDisplayName("\u{1F600}".repeat(300)) ?? "";
    assert.equal(Array.from(emoji).length, 200);
    assert.ok(!/[\uD800-\uDBFF]$/.test(emoji));
  });

  test("userinfo names are cleaned before they are stored", async () => {
    const recorded: (string | null)[] = [];
    const fetcher = new ProfileFetcher({
      issuerUrl: ISSUER,
      now: () => NOW,
      store: {
        recordProfileCheck: (_id, name) => {
          recorded.push(name);
          return Promise.resolve();
        },
      },
      fetchFn: (input) =>
        Promise.resolve(
          (typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url
          ).endsWith("openid-configuration")
            ? Response.json({
                issuer: ISSUER,
                userinfo_endpoint: "https://idp.example.invalid/userinfo/",
              })
            : Response.json({ name: "Ada\u202E  \nLovelace" }),
        ),
    });
    await fetcher.refresh("p1", "Bearer t");
    assert.deepEqual(recorded, ["Ada Lovelace"]);
  });
});
