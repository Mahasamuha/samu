import { createServer } from "node:http";
import {
  log,
  OidcDiscovery,
  shutdownOnSignal,
  TokenVerifier,
} from "@samu/server-kit";
import { BifrostClient } from "./bifrost.js";
import { loadConfig } from "./config.js";
import { KeyRing } from "./crypto.js";
import { Accounts } from "./db/index.js";
import { DrizzleStore } from "./db/store.js";
import { createHandler } from "./server.js";
import { ProfileFetcher } from "./userinfo.js";
import { VirtualKeyService } from "./virtualKeys.js";

const config = loadConfig();
const discovery = new OidcDiscovery({ issuerUrl: config.issuerUrl });
const accounts = new Accounts(config.database);
accounts.startMigrating();

const store = new DrizzleStore(
  accounts.db,
  new KeyRing(config.masterKey, config.previousMasterKey),
);

const handler = createHandler({
  config,
  dbHealthy: () => accounts.healthy(),
  verifier: new TokenVerifier(config, discovery),
  principals: store,
  profiles: new ProfileFetcher({
    issuerUrl: config.issuerUrl,
    discovery,
    store,
  }),
  virtualKeys: new VirtualKeyService(store, new BifrostClient(config), config),
});
const server = createServer((req, res) => void handler(req, res));
server.listen(config.port, () =>
  log("listening", { version: config.version, port: config.port }),
);

shutdownOnSignal(server, { onClosed: () => accounts.close() });
