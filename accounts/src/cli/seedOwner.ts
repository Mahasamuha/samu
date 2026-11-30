// Usage: node dist/cli/seedOwner.js --sub <sub>
// Reads SEED_ANTHROPIC_API_KEY, SEED_BIFROST_VIRTUAL_KEY_ID and SEED_BIFROST_VIRTUAL_KEY from the environment, asking on the terminal for any that is missing.
import { BifrostClient } from "../bifrost.js";
import { seedOwner } from "../seed.js";
import { envOrPrompt, openStore, parseOptions, runCommand } from "./shared.js";

const { config, accounts, store } = openStore();

await runCommand(
  async () => {
    const { sub } = parseOptions(process.argv.slice(2), ["sub"]);
    if (!sub) throw new Error("--sub <sub> is required");
    const input = {
      subject: sub,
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
    const { principal, credentialId, reused } = await seedOwner(
      {
        principals: store,
        store,
        bifrost: new BifrostClient(config),
        defaults: config,
      },
      input,
    );
    console.log(
      `seeded owner principal ${principal.id}, anthropic credential ${credentialId}`,
    );
    if (reused)
      console.log(
        "the existing Bifrost provider key was kept and the virtual key re-pinned to it; to change the key value use PUT /credentials/anthropic",
      );
  },
  () => accounts.close(),
);
