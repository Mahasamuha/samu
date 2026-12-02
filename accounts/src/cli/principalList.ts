// Usage: node dist/cli/principalList.js
// Prints id, display name and last-seen time. The identity provider's subject is never printed.
import { openStore, runCommand } from "./shared.js";

const { accounts, store } = openStore();

await runCommand(
  async () => {
    for (const principal of await store.listPrincipals())
      console.log(
        [
          principal.id,
          principal.displayName ?? "(no name)",
          principal.lastSeenAt.toISOString(),
        ].join("\t"),
      );
  },
  () => accounts.close(),
);
