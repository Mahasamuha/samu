import { createServer } from "node:http";
import {
  InternalTokenVerifier,
  log,
  RemoteKeySource,
  shutdownOnSignal,
} from "@samu/server-kit";
import { loadConfig } from "./config.js";
import { createHandler } from "./server.js";
import { AccountsVirtualKeys } from "./virtualKey.js";

const config = loadConfig();
const accounts = {
  baseUrl: config.accountsUrl,
  serviceToken: config.accountsSummarizerToken,
};
const handle = createHandler(config, {
  // Internal tokens only: the user's token never reaches this service. Keys come from accounts, cached and
  // refetched on an unknown kid.
  verifier: new InternalTokenVerifier(new RemoteKeySource(accounts)),
  virtualKeys: new AccountsVirtualKeys(accounts),
});

const httpServer = createServer((req, res) => void handle(req, res));
httpServer.listen(config.port, () =>
  log("listening", { version: config.version, port: config.port }),
);

shutdownOnSignal(httpServer);
