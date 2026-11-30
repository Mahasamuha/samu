import { createServer } from "node:http";
import { TokenVerifier } from "./auth.js";
import { BifrostClient } from "./bifrost.js";
import { loadConfig } from "./config.js";
import { KeyRing } from "./crypto.js";
import { Accounts } from "./db/index.js";
import { DrizzleStore } from "./db/store.js";
import { log } from "./logging.js";
import { createHandler } from "./server.js";
import { ProfileFetcher } from "./userinfo.js";
import { VirtualKeyService } from "./virtualKeys.js";

const config = loadConfig();
const accounts = new Accounts(config.database);
accounts.startMigrating();

const store = new DrizzleStore(
  accounts.db,
  new KeyRing(config.masterKey, config.previousMasterKey),
);

const handler = createHandler({
  config,
  dbHealthy: () => accounts.healthy(),
  verifier: new TokenVerifier(config),
  principals: store,
  profiles: new ProfileFetcher({ issuerUrl: config.issuerUrl, store }),
  virtualKeys: new VirtualKeyService(store, new BifrostClient(config), config),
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
