import { createServer } from "node:http";
import { log, shutdownOnSignal } from "@samu/server-kit";
import { loadConfig } from "./config.js";
import { createHandler } from "./server.js";
import { accountsDeps } from "./virtualKey.js";

const config = loadConfig();
const handle = createHandler(
  config,
  accountsDeps({
    baseUrl: config.accountsUrl,
    serviceToken: config.accountsSummarizerToken,
  }),
);

const httpServer = createServer((req, res) => void handle(req, res));
httpServer.listen(config.port, () =>
  log("listening", { version: config.version, port: config.port }),
);

shutdownOnSignal(httpServer);
