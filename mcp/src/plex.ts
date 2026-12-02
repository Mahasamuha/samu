import { request } from "node:https";
import { checkServerIdentity } from "node:tls";
import { log } from "@samu/server-kit";

/**
 * `music_find` backed by the user's Plex music library: turns what the user said into the exact names
 * the library uses, which the phone's music player app then matches by exact name.
 */

export class PlexError extends Error {}

export type MusicKind = "album" | "song" | "artist" | "playlist" | "genre";

export interface MusicRequest {
  kind: MusicKind;
  name: string;
  artist?: string;
}

export interface MusicItem {
  kind: MusicKind;
  name: string;
  artist?: string;
  album?: string;
}

export type MusicResult =
  | { status: "found"; item: MusicItem }
  | { status: "not_found"; suggestions: MusicItem[] };

interface Entry {
  type?: string;
  title: string;
  /** Albums: the artist. Tracks: the album. */
  parentTitle?: string;
  /** Tracks: the artist. */
  grandparentTitle?: string;
}

interface Container {
  MediaContainer?: {
    Directory?: Entry[];
    Metadata?: Entry[];
    Hub?: { type?: string; Metadata?: Entry[] }[];
  };
}

const HUB_KINDS = { album: "album", song: "track", artist: "artist" } as const;
const MAX_SUGGESTIONS = 5;
/** Genres and playlists listed when none matches. */
const MAX_LISTED = 40;

/** A person's Plex connection, as stored by accounts (docs/phase4-api.md §5). */
export interface PlexFields {
  token: string;
  url: string;
  /** The name on the server's certificate when it differs from the host in `url` (a *.plex.direct name). */
  tlsName?: string;
  /** Title of the library section holding the music; "Music" when unset. */
  musicSection?: string;
}

export async function musicFind(
  config: PlexFields,
  req: MusicRequest,
): Promise<MusicResult> {
  const section = await musicSection(config);
  if (req.kind === "genre" || req.kind === "playlist") {
    const json =
      req.kind === "genre"
        ? await get(config, `/library/sections/${section}/genre`)
        : await get(config, "/playlists?playlistType=audio");
    const titles = (
      json.MediaContainer?.Directory ??
      json.MediaContainer?.Metadata ??
      []
    ).map((entry) => entry.title);
    const match = bestTitle(titles, req.name);
    if (match)
      return { status: "found", item: { kind: req.kind, name: match } };
    // A library has few genres and playlists, and the right one often shares no word with the request
    // ("musical" is "Stage & Screen"), so all of them go back for the model to choose from.
    return {
      status: "not_found",
      suggestions: titles
        .slice(0, MAX_LISTED)
        .map((name) => ({ kind: req.kind, name })),
    };
  }

  const json = await get(
    config,
    `/hubs/search?query=${encodeURIComponent(req.name)}&sectionId=${section}&limit=10`,
  );
  const hubs = json.MediaContainer?.Hub ?? [];
  const items = (hubKind: string, kind: MusicKind): MusicItem[] =>
    hubs
      .filter((hub) => hub.type === hubKind)
      .flatMap((hub) => hub.Metadata ?? [])
      .map((entry) => toItem(kind, entry));

  const candidates = items(HUB_KINDS[req.kind], req.kind);
  const named = candidates.filter(
    (item) => normalize(item.name) === normalize(req.name),
  );
  // Only titles that contain the request: the reverse would let a short title ("I") match a longer request.
  const pool =
    named.length > 0
      ? named
      : candidates.filter((item) =>
          normalize(item.name).includes(normalize(req.name)),
        );
  const wantedArtist = req.artist ? normalize(req.artist) : undefined;
  const byArtist = wantedArtist
    ? pool.filter(
        (item) =>
          item.artist !== undefined &&
          (normalize(item.artist) === wantedArtist ||
            matches(item.artist, wantedArtist)),
      )
    : [];
  // An artist that fits beats a name that fits; the exact artist beats a partial one.
  const exactArtist = byArtist.filter(
    (item) => normalize(item.artist ?? "") === wantedArtist,
  );
  const found = exactArtist[0] ?? byArtist[0] ?? pool[0];
  if (found) return { status: "found", item: found };

  // The library can hold the same album twice (editions), so repeats are dropped.
  const seen = new Set<string>();
  const suggestions = [
    items("album", "album"),
    items("track", "song"),
    items("artist", "artist"),
  ]
    .flat()
    .filter((item) => {
      const key = `${item.kind}|${item.name}|${item.artist ?? ""}`;
      return !seen.has(key) && seen.add(key);
    });
  return {
    status: "not_found",
    suggestions: suggestions.slice(0, MAX_SUGGESTIONS),
  };
}

function toItem(kind: MusicKind, entry: Entry): MusicItem {
  if (kind === "song") {
    return {
      kind,
      name: entry.title,
      ...(entry.grandparentTitle ? { artist: entry.grandparentTitle } : {}),
      ...(entry.parentTitle ? { album: entry.parentTitle } : {}),
    };
  }
  if (kind === "album")
    return {
      kind,
      name: entry.title,
      ...(entry.parentTitle ? { artist: entry.parentTitle } : {}),
    };
  return { kind, name: entry.title };
}

/**
 * Lowercase, without punctuation, single-spaced, so "Don’t" matches "don't" and "money money money"
 * matches "Money, Money, Money" (speech recognition writes no punctuation).
 */
function normalize(value: string): string {
  return value
    .replace(/[‘’‛]/g, "'")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}' ]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function matches(title: string, name: string): boolean {
  const a = normalize(title);
  const b = normalize(name);
  return a.includes(b) || b.includes(a);
}

/** The title that equals the name, else the first that contains it or is contained by it. */
function bestTitle(titles: string[], name: string): string | undefined {
  return (
    titles.find((title) => normalize(title) === normalize(name)) ??
    titles.find((title) => matches(title, name))
  );
}

/** The key of the library section named in the config. */
async function musicSection(config: PlexFields): Promise<string> {
  const json = (await get(config, "/library/sections")) as {
    MediaContainer?: { Directory?: (Entry & { key: string })[] };
  };
  const sectionName = config.musicSection ?? "Music";
  const wanted = normalize(sectionName);
  const section = json.MediaContainer?.Directory?.find(
    (entry) => entry.type === "artist" && normalize(entry.title) === wanted,
  );
  if (!section)
    throw new PlexError(`No music library section called ${sectionName}`);
  return section.key;
}

/** The most of a Plex answer that is read; a music library listing is far smaller. */
const MAX_BODY_BYTES = 2 * 1024 * 1024;
/** The whole request, connection to last byte; the socket timeout alone only catches silence. */
const DEADLINE_MS = 10_000;

/**
 * GET against the Plex server. Plex serves a certificate issued for a *.plex.direct name, not the LAN
 * host, so with a TLS name the certificate is checked against that name instead of the URL's host.
 * The CA chain is always verified. The token travels in a header and appears in no message or log.
 * The URL is the person's own setting, so what reaches the tool result is generic ("Plex unreachable"): the
 * cause (error name and code only) goes to the log, never the message, host or response body.
 */
function get(config: PlexFields, path: string): Promise<Container> {
  return new Promise((resolve, reject) => {
    const tlsName = config.tlsName;
    let settled = false;
    const fail = (message: string, detail: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      log("plex_request_failed", { detail });
      req.destroy();
      reject(new PlexError(message));
    };
    const failed = (e: NodeJS.ErrnoException) =>
      fail("Plex unreachable", e.code ? `${e.name} ${e.code}` : e.name);

    const req = request(
      new URL(path, config.url),
      {
        method: "GET",
        headers: {
          accept: "application/json",
          "x-plex-token": config.token,
          "x-plex-product": "Samu",
        },
        timeout: 5_000,
        ...(tlsName
          ? {
              checkServerIdentity: (
                _host: string,
                cert: Parameters<typeof checkServerIdentity>[1],
              ) => checkServerIdentity(tlsName, cert),
            }
          : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_BODY_BYTES)
            return fail(
              "Plex returned an unexpected response",
              "body too large",
            );
          chunks.push(chunk);
        });
        res.on("error", failed);
        res.on("end", () => {
          if (settled) return;
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300)
            return fail(`Plex answered ${res.statusCode}`, "bad status");
          try {
            const json = JSON.parse(
              Buffer.concat(chunks).toString("utf8"),
            ) as Container;
            settled = true;
            clearTimeout(deadline);
            resolve(json);
          } catch {
            fail("Plex returned an unexpected response", "bad json");
          }
        });
      },
    );
    const deadline = setTimeout(
      () => fail("Plex unreachable", "deadline"),
      DEADLINE_MS,
    );
    req.on("timeout", () => fail("Plex unreachable", "socket timeout"));
    // A failed connection to every address is an AggregateError with an empty message; the code says why.
    req.on("error", failed);
    req.end();
  });
}
