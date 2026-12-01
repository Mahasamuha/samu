import { createServer } from "node:http";
import {
  InternalTokenVerifier,
  log,
  RemoteKeySource,
  shutdownOnSignal,
} from "@samu/server-kit";
import { loadCatalog } from "./capabilities.js";
import { loadConfig } from "./config.js";
import { AccountsCredentials } from "./credentials.js";
import { createHandlers } from "./server.js";

const config = loadConfig();
const catalog = loadCatalog();
const { handle } = createHandlers(config, catalog, {
  // Internal tokens only: the user's token never reaches this service. Keys come from accounts, cached and
  // refetched on an unknown kid.
  verifier: new InternalTokenVerifier(
    new RemoteKeySource({
      url: `${config.accountsUrl}/internal/signing-keys`,
      headers: { "x-samu-service-token": config.accountsMcpToken },
    }),
  ),
  credentials: new AccountsCredentials({
    baseUrl: config.accountsUrl,
    serviceToken: config.accountsMcpToken,
  }),
});

// Routes: see handle() in server.ts.
const httpServer = createServer((req, res) => void handle(req, res));
httpServer.listen(config.port, () =>
  log("listening", { version: config.version, port: config.port }),
);

shutdownOnSignal(httpServer);
