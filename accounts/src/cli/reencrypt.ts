// Usage: node dist/cli/reencrypt.js
// Re-encrypts every value still sealed with the previous master key (ACCOUNTS_MASTER_KEY_PREVIOUS) under the current
// one, so the previous key can be removed afterwards. Prints row counts only.
import { reencryptAll } from "../reencrypt.js";
import { openStore, runCommand } from "./shared.js";

const { accounts, store } = openStore();

await runCommand(
  async () => {
    const counts = await reencryptAll(store);
    for (const [table, count] of Object.entries(counts))
      console.log(`${table}: ${count}`);
  },
  () => accounts.close(),
);
