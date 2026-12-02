// Usage: node dist/cli/seedOwner.js --sub <sub> [--only connectors]
// Reads SEED_ANTHROPIC_API_KEY, SEED_BIFROST_VIRTUAL_KEY_ID and SEED_BIFROST_VIRTUAL_KEY from the environment, asking on the terminal for any that is missing.
// With `--only connectors`, the Anthropic values are not asked for: only the owner's other credentials are imported (a rerun after the first seed).
// Also imports, when given (environment or terminal, blank skips): SEED_BRAVE_API_KEY, SEED_PIRATE_WEATHER_API_KEY, and SEED_PLEX_TOKEN with SEED_PLEX_URL, SEED_PLEX_TLS_NAME and SEED_PLEX_MUSIC_SECTION.
import { BifrostClient } from "../bifrost.js";
import { seedOwner } from "../seed.js";
import { readSeedConnectors } from "./seedConnectors.js";
import {
  envOrPrompt,
  openStore,
  optionalEnvOrPrompt,
  parseOptions,
  runCommand,
} from "./shared.js";

const { config, accounts, store } = openStore();

await runCommand(
  async () => {
    const { sub, only } = parseOptions(process.argv.slice(2), ["sub", "only"]);
    if (!sub) throw new Error("--sub <sub> is required");
    if (only !== undefined && only !== "connectors")
      throw new Error("--only takes the value connectors");
    const anthropic =
      only === "connectors"
        ? {}
        : {
            anthropicApiKey: await envOrPrompt(
              process.env,
              "SEED_ANTHROPIC_API_KEY",
              true,
            ),
            virtualKeyId: await envOrPrompt(
              process.env,
              "SEED_BIFROST_VIRTUAL_KEY_ID",
              false,
            ),
            virtualKeyValue: await envOrPrompt(
              process.env,
              "SEED_BIFROST_VIRTUAL_KEY",
              true,
            ),
          };
    const input = {
      subject: sub,
      ...anthropic,
      connectors: await readSeedConnectors((name, { secret, required }) =>
        required
          ? envOrPrompt(process.env, name, secret)
          : optionalEnvOrPrompt(process.env, name, secret),
      ),
    };
    const { principal, credentialId, reused, imported } = await seedOwner(
      {
        principals: store,
        store,
        bifrost: new BifrostClient(config),
        defaults: config,
      },
      input,
    );
    console.log(
      credentialId
        ? `seeded owner principal ${principal.id}, anthropic credential ${credentialId}`
        : `owner principal ${principal.id}`,
    );
    if (imported.length > 0)
      console.log(`imported credentials for ${imported.join(", ")}`);
    if (reused)
      console.log(
        "the existing Bifrost provider key was kept and the virtual key re-pinned to it; to change the key value use PUT /credentials/anthropic",
      );
  },
  () => accounts.close(),
);
