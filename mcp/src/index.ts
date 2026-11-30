import { createServer } from "node:http";
import { log, shutdownOnSignal } from "@samu/server-kit";
import { loadCatalog } from "./capabilities.js";
import { loadConfig } from "./config.js";
import { createHandlers } from "./server.js";

const config = loadConfig();
const catalog = loadCatalog();
const { handle } = createHandlers(config, catalog);

// Routes: see handle() in server.ts.
const httpServer = createServer((req, res) => void handle(req, res));
httpServer.listen(config.port, () =>
  log("listening", { version: config.version, port: config.port }),
);

shutdownOnSignal(httpServer);
