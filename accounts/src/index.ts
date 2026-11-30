import { createServer } from "node:http";
import { loadConfig } from "./config.js";
import { Accounts } from "./db/index.js";
import { log } from "./logging.js";
import { createHandler } from "./server.js";

const config = loadConfig();
const accounts = new Accounts(config.database);
accounts.startMigrating();

const handler = createHandler({
  config,
  dbHealthy: () => accounts.healthy(),
});
const server = createServer((req, res) => void handler(req, res));
server.listen(config.port, () =>
  log("listening", { version: config.version, port: config.port }),
);

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    log("shutdown", { signal });
    server.close(() => {
      void accounts.close().finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(0), 10_000).unref();
  });
}
