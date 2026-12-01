/** Reads one value: undefined when the operator skips it. `required` values may not be skipped. */
export type ReadValue = (
  name: string,
  options: { secret: boolean; required: boolean },
) => Promise<string | undefined>;

/**
 * The other connectors the seed imports as the owner's credentials (docs/phase4-api.md §7): Brave, Pirate Weather
 * and Plex, each only if its value was given. Plex needs its token and URL together; its certificate name and
 * music library are optional. Values are returned for the store to encrypt and are never printed.
 */
export async function readSeedConnectors(
  read: ReadValue,
): Promise<Record<string, Record<string, string>>> {
  const connectors: Record<string, Record<string, string>> = {};

  const brave = await read("SEED_BRAVE_API_KEY", {
    secret: true,
    required: false,
  });
  if (brave) connectors.brave = { apiKey: brave };

  const weather = await read("SEED_PIRATE_WEATHER_API_KEY", {
    secret: true,
    required: false,
  });
  if (weather) connectors.pirate_weather = { apiKey: weather };

  const token = await read("SEED_PLEX_TOKEN", {
    secret: true,
    required: false,
  });
  if (token) {
    const url = await read("SEED_PLEX_URL", { secret: false, required: true });
    const tlsName = await read("SEED_PLEX_TLS_NAME", {
      secret: false,
      required: false,
    });
    const musicSection = await read("SEED_PLEX_MUSIC_SECTION", {
      secret: false,
      required: false,
    });
    connectors.plex = {
      token,
      url: url as string,
      ...(tlsName ? { tlsName } : {}),
      ...(musicSection ? { musicSection } : {}),
    };
  }
  return connectors;
}
