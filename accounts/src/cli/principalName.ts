// Usage: node dist/cli/principalName.js --id <principal id> --name <display name>
import { openStore, parseOptions, runCommand } from "./shared.js";

const { accounts, store } = openStore();

await runCommand(
  async () => {
    const { id, name } = parseOptions(process.argv.slice(2), ["id", "name"]);
    if (!id || !name?.trim()) throw new Error("--id and --name are required");
    if (!(await store.setDisplayName(id, name.trim())))
      throw new Error("no principal with that id");
    console.log(`display name set for ${id}`);
  },
  () => accounts.close(),
);
