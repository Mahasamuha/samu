import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { HttpError } from "@samu/server-kit";
import {
  CATALOG,
  CONNECTOR_ID_PATTERN,
  getConnector,
  isShareable,
  validateFields,
  type Connector,
} from "../src/catalog.js";

describe("catalog", () => {
  test("holds the five connectors from the contract", () => {
    assert.deepEqual(
      CATALOG.map((c) => c.id),
      ["anthropic", "brave", "pirate_weather", "plex", "constellation"],
    );
  });

  test("ids are unique and match the id pattern", () => {
    const ids = CATALOG.map((c) => c.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const id of ids) assert.match(id, CONNECTOR_ID_PATTERN);
  });

  test("only anthropic targets the LLM", () => {
    assert.deepEqual(
      CATALOG.filter((c) => c.target === "llm").map((c) => c.id),
      ["anthropic"],
    );
  });

  test("field names are camelCase and unique within a connector; at least one is required and secret", () => {
    for (const connector of CATALOG) {
      if (connector.auth.kind !== "api_key") continue;
      const names = connector.auth.fields.map((f) => f.name);
      assert.equal(new Set(names).size, names.length, connector.id);
      for (const name of names) assert.match(name, /^[a-z][A-Za-z0-9]*$/);
      assert.ok(
        connector.auth.fields.some((f) => f.required && f.secret),
        `${connector.id} needs a required secret field`,
      );
    }
  });

  test("plex has the four fields from the contract", () => {
    const plex = getConnector("plex");
    assert.ok(plex?.auth.kind === "api_key");
    assert.deepEqual(
      plex.auth.fields.map((f) => [f.name, f.secret, f.required]),
      [
        ["token", true, true],
        ["url", false, true],
        ["tlsName", false, false],
        ["musicSection", false, false],
      ],
    );
  });

  test("constellation is the only OAuth connector, shares nothing, and leaves out destructive tools", () => {
    const oauth = CATALOG.filter((c) => c.auth.kind === "oauth_mcp");
    assert.deepEqual(
      oauth.map((c) => c.id),
      ["constellation"],
    );
    const auth = oauth[0]?.auth;
    assert.ok(auth?.kind === "oauth_mcp");
    assert.equal(auth.upstreamUrlEnv, "CONSTELLATION_MCP_URL");
    for (const left of ["delete", "move", "copy", "list_hosts"])
      assert.ok(!(left in auth.tools), left);
    for (const [name, tool] of Object.entries(auth.tools))
      assert.equal(
        tool.confirmation !== undefined,
        !tool.readOnlyHint,
        `${name}: exactly the writes carry a confirmation`,
      );
    assert.ok(!isShareable(oauth[0]!));
  });

  test("API-key connectors are shareable", () => {
    for (const id of ["anthropic", "brave", "pirate_weather", "plex"])
      assert.ok(isShareable(getConnector(id)!), id);
  });

  test("unknown ids are undefined", () => {
    assert.equal(getConnector("nope"), undefined);
  });
});

describe("validateFields", () => {
  const brave = getConnector("brave") as Connector;
  const plex = getConnector("plex") as Connector;

  function invalid(connector: Connector, raw: unknown): HttpError {
    try {
      validateFields(connector, raw);
    } catch (e) {
      assert.ok(e instanceof HttpError);
      assert.equal(e.status, 400);
      assert.equal(e.reason, "invalid_fields");
      return e;
    }
    assert.fail("expected invalid_fields");
  }

  test("trims values and returns only the catalog's fields", () => {
    assert.deepEqual(validateFields(brave, { apiKey: "  abc \n" }), {
      apiKey: "abc",
    });
  });

  test("drops an optional field left blank, keeps a given one", () => {
    assert.deepEqual(
      validateFields(plex, {
        token: "t",
        url: "https://plex.example.invalid",
        tlsName: "  ",
        musicSection: "Music",
      }),
      {
        token: "t",
        url: "https://plex.example.invalid",
        musicSection: "Music",
      },
    );
  });

  test("a missing or blank required field is named in the message", () => {
    assert.match(invalid(plex, { token: "t" }).message, /url/);
    assert.match(invalid(brave, { apiKey: "   " }).message, /apiKey/);
    assert.match(invalid(brave, {}).message, /apiKey/);
  });

  test("an unknown field is refused, and its name is echoed only when it is plain", () => {
    assert.match(invalid(brave, { apiKey: "a", extra: "b" }).message, /extra/);
    const odd = "sk-live-0123456789abcdef0123456789abcdef";
    assert.ok(
      !invalid(brave, { apiKey: "a", [odd]: "b" }).message.includes(odd),
    );
  });

  test("a value is never echoed back in a message", () => {
    const secret = "do-not-echo-0123456789";
    for (const raw of [
      { apiKey: 12 },
      { apiKey: "x".repeat(4097) },
      { apiKey: secret, other: secret },
      secret,
      [secret],
      null,
    ])
      assert.ok(!invalid(brave, raw).message.includes(secret));
  });

  test("values over 4096 characters are refused after trimming; exactly 4096 is fine", () => {
    assert.equal(
      validateFields(brave, { apiKey: ` ${"a".repeat(4096)} ` }).apiKey?.length,
      4096,
    );
    assert.match(invalid(brave, { apiKey: "a".repeat(4097) }).message, /4096/);
  });

  test("non-string values and non-object fields are refused", () => {
    invalid(brave, { apiKey: 5 });
    invalid(brave, { apiKey: null });
    invalid(brave, "apiKey");
    invalid(brave, ["apiKey"]);
    invalid(brave, undefined);
  });
});
