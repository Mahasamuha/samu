import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { afterEach, mock, test } from "node:test";
import { musicFind, PlexError, type PlexFields } from "../src/plex.js";
import { captureLogs } from "@samu/server-kit/testing";
import { FAKE_KEY } from "./helpers.js";

// plex.ts uses node:https directly (for the TLS name check), so the tests replace https.request with a fake
// Plex server keyed by path. syncBuiltinESMExports makes the ESM named import see the replacement.
const realRequest = https.request;
afterEach(() => {
  https.request = realRequest;
  syncBuiltinESMExports();
  mock.timers.reset();
});

interface Seen {
  url: URL;
  headers: Record<string, string>;
  options: Record<string, unknown>;
  destroyed: boolean;
}

type Reply = {
  status?: number;
  body?: unknown;
  raw?: string;
  /** Never answers, as a server that accepts the connection and goes quiet. */
  hang?: true;
  error?: NodeJS.ErrnoException;
};

function fakePlex(route: (path: string) => Reply): Seen[] {
  const seen: Seen[] = [];
  const fake = (
    url: URL,
    options: Record<string, unknown>,
    callback: (res: EventEmitter & { statusCode?: number }) => void,
  ) => {
    const entry: Seen = {
      url,
      headers: options.headers as Record<string, string>,
      options,
      destroyed: false,
    };
    seen.push(entry);
    const req = new EventEmitter() as EventEmitter & {
      end(): void;
      destroy(e?: Error): void;
    };
    req.destroy = (e) => {
      entry.destroyed = true;
      if (e) req.emit("error", e);
    };
    req.end = () => {
      const reply = route(url.pathname + url.search);
      if (reply.hang) return;
      queueMicrotask(() => {
        if (reply.error) return req.emit("error", reply.error);
        const res = new EventEmitter() as EventEmitter & {
          statusCode?: number;
        };
        res.statusCode = reply.status ?? 200;
        callback(res);
        res.emit(
          "data",
          Buffer.from(reply.raw ?? JSON.stringify(reply.body ?? {})),
        );
        res.emit("end");
      });
    };
    return req;
  };
  https.request = fake as unknown as typeof https.request;
  syncBuiltinESMExports();
  return seen;
}

const config: PlexFields = {
  url: "https://127.0.0.1:32400",
  token: FAKE_KEY,
};
const sections = {
  MediaContainer: {
    Directory: [
      { key: "1", type: "movie", title: "Music" },
      { key: "7", type: "artist", title: "Music" },
    ],
  },
};

const hubs = (...hub: { type: string; Metadata: unknown[] }[]) => ({
  MediaContainer: { Hub: hub },
});

test("finds an album by name, with its artist", async () => {
  const seen = fakePlex((path) =>
    path === "/library/sections"
      ? { body: sections }
      : {
          body: hubs({
            type: "album",
            Metadata: [{ title: "Greatest Hits", parentTitle: "Some Band" }],
          }),
        },
  );
  const result = await musicFind(config, {
    kind: "album",
    name: "greatest hits",
  });
  assert.deepEqual(result, {
    status: "found",
    item: { kind: "album", name: "Greatest Hits", artist: "Some Band" },
  });
  const search = seen.at(-1)!.url;
  assert.equal(search.pathname, "/hubs/search");
  assert.equal(search.searchParams.get("sectionId"), "7");
});

test("the token is sent in a header and appears in no URL or result", async () => {
  const seen = fakePlex((path) =>
    path === "/library/sections"
      ? { body: sections }
      : { body: hubs({ type: "artist", Metadata: [{ title: "Some Band" }] }) },
  );
  const result = await musicFind(config, { kind: "artist", name: "some band" });
  assert.equal(seen[0]!.headers["x-plex-token"], FAKE_KEY);
  for (const s of seen) assert.ok(!s.url.href.includes(FAKE_KEY));
  assert.ok(!JSON.stringify(result).includes(FAKE_KEY));
});

test("a song prefers the requested artist among same-named songs", async () => {
  fakePlex((path) =>
    path === "/library/sections"
      ? { body: sections }
      : {
          body: hubs({
            type: "track",
            Metadata: [
              {
                title: "Home",
                parentTitle: "Album One",
                grandparentTitle: "Band A",
              },
              {
                title: "Home",
                parentTitle: "Album Two",
                grandparentTitle: "Band B",
              },
            ],
          }),
        },
  );
  const result = await musicFind(config, {
    kind: "song",
    name: "Home",
    artist: "band b",
  });
  assert.deepEqual(result, {
    status: "found",
    item: { kind: "song", name: "Home", artist: "Band B", album: "Album Two" },
  });
});

test("punctuation and case are ignored when matching", async () => {
  fakePlex((path) =>
    path === "/library/sections"
      ? { body: sections }
      : {
          body: hubs({
            type: "track",
            Metadata: [
              { title: "Money, Money, Money", grandparentTitle: "Band" },
            ],
          }),
        },
  );
  const result = await musicFind(config, {
    kind: "song",
    name: "money money money",
  });
  assert.equal(result.status, "found");
});

test("a short library title does not match a longer request", async () => {
  fakePlex((path) =>
    path === "/library/sections"
      ? { body: sections }
      : {
          body: hubs({
            type: "album",
            Metadata: [{ title: "I", parentTitle: "X" }],
          }),
        },
  );
  const result = await musicFind(config, {
    kind: "album",
    name: "I Want It All",
  });
  assert.equal(result.status, "not_found");
});

test("not found returns de-duplicated, capped suggestions", async () => {
  const albums = Array.from({ length: 4 }, () => ({
    title: "Other",
    parentTitle: "X",
  }));
  fakePlex((path) =>
    path === "/library/sections"
      ? { body: sections }
      : {
          body: hubs(
            { type: "album", Metadata: albums },
            {
              type: "track",
              Metadata: [1, 2, 3, 4, 5, 6].map((n) => ({
                title: `Song ${n}`,
                grandparentTitle: "X",
                parentTitle: "Other",
              })),
            },
          ),
        },
  );
  const result = await musicFind(config, { kind: "album", name: "Missing" });
  assert.equal(result.status, "not_found");
  if (result.status !== "not_found") return;
  assert.equal(result.suggestions.length, 5);
  assert.equal(result.suggestions.filter((s) => s.name === "Other").length, 1);
});

test("a genre matches loosely; when nothing matches, the genres are listed", async () => {
  fakePlex((path) =>
    path === "/library/sections"
      ? { body: sections }
      : {
          body: {
            MediaContainer: {
              Directory: [{ title: "Rock" }, { title: "Stage & Screen" }],
            },
          },
        },
  );
  assert.deepEqual(await musicFind(config, { kind: "genre", name: "rock" }), {
    status: "found",
    item: { kind: "genre", name: "Rock" },
  });
  assert.deepEqual(
    await musicFind(config, { kind: "genre", name: "musical" }),
    {
      status: "not_found",
      suggestions: [
        { kind: "genre", name: "Rock" },
        { kind: "genre", name: "Stage & Screen" },
      ],
    },
  );
});

test("playlists come from the audio playlist listing", async () => {
  const seen = fakePlex((path) =>
    path === "/library/sections"
      ? { body: sections }
      : { body: { MediaContainer: { Metadata: [{ title: "Road Trip" }] } } },
  );
  const result = await musicFind(config, {
    kind: "playlist",
    name: "road trip",
  });
  assert.deepEqual(result, {
    status: "found",
    item: { kind: "playlist", name: "Road Trip" },
  });
  assert.equal(seen.at(-1)!.url.pathname, "/playlists");
});

test("a missing music section is a PlexError naming the section", async () => {
  fakePlex(() => ({
    body: {
      MediaContainer: {
        Directory: [{ key: "1", type: "movie", title: "Music" }],
      },
    },
  }));
  await assert.rejects(
    musicFind(config, { kind: "album", name: "x" }),
    (e) =>
      e instanceof PlexError &&
      /No music library section called Music/.test(e.message),
  );
});

test("the section name is matched without regard to case", async () => {
  fakePlex((path) =>
    path === "/library/sections" ? { body: sections } : { body: hubs() },
  );
  const result = await musicFind(
    { ...config, musicSection: "music" },
    { kind: "album", name: "x" },
  );
  assert.equal(result.status, "not_found");
});

test("failures are generic PlexErrors: no host, code, token or body in the message, the cause in the log", async () => {
  const logs = captureLogs();
  const ask = () => musicFind(config, { kind: "album", name: "x" });
  const message = async () => {
    try {
      await ask();
    } catch (e) {
      assert.ok(e instanceof PlexError);
      return e.message;
    }
    return assert.fail("expected a rejection");
  };
  fakePlex(() => ({ status: 401 }));
  assert.equal(await message(), "Plex answered 401");
  fakePlex(() => ({ raw: "<html>" }));
  assert.equal(await message(), "Plex returned an unexpected response");
  fakePlex(() => ({
    error: Object.assign(new Error(config.url), { code: "ECONNREFUSED" }),
  }));
  assert.equal(await message(), "Plex unreachable");
  const logged = logs.join("\n");
  assert.match(logged, /ECONNREFUSED/);
  assert.ok(!logged.includes(FAKE_KEY));
  assert.ok(!logged.includes(config.url));
});

test("an answer over 2 MB is cut off: the request is destroyed and the call rejected", async () => {
  captureLogs();
  const seen = fakePlex(() => ({ raw: "x".repeat(2 * 1024 * 1024 + 1) }));
  await assert.rejects(
    musicFind(config, { kind: "album", name: "x" }),
    (e) =>
      e instanceof PlexError &&
      e.message === "Plex returned an unexpected response",
  );
  assert.equal(seen[0]?.destroyed, true);
});

test("a server that goes quiet is given up on after 10 s, not left hanging", async () => {
  captureLogs();
  mock.timers.enable({ apis: ["setTimeout"] });
  const seen = fakePlex(() => ({ hang: true }));
  const result = assert.rejects(
    musicFind(config, { kind: "album", name: "x" }),
    (e) => e instanceof PlexError && e.message === "Plex unreachable",
  );
  mock.timers.tick(10_000);
  await result;
  assert.equal(seen[0]?.destroyed, true);
});

test("with a TLS name, certificate identity is checked against it, not the URL host", async () => {
  const seen = fakePlex(() => ({ body: sections }));
  await musicFind(
    { ...config, tlsName: "name.example.invalid" },
    { kind: "playlist", name: "x" },
  ).catch(() => undefined);
  assert.equal(typeof seen[0]!.options.checkServerIdentity, "function");
  const without = fakePlex(() => ({ body: sections }));
  await musicFind(config, { kind: "playlist", name: "x" }).catch(
    () => undefined,
  );
  assert.equal(without[0]!.options.checkServerIdentity, undefined);
});
