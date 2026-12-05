import { createServer } from "node:http";
import {
  clientMetadataUrl,
  InternalTokenVerifier,
  log,
  OidcDiscovery,
  shutdownOnSignal,
  TokenVerifier,
} from "@samu/server-kit";
import { BifrostClient } from "./bifrost.js";
import { Cleanup } from "./cleanup.js";
import { loadConfig } from "./config.js";
import { ConnectService } from "./connect.js";
import { CredentialService } from "./credentials.js";
import { KeyRing } from "./crypto.js";
import { GrantService } from "./grants.js";
import { Accounts } from "./db/index.js";
import { DrizzleStore } from "./db/store.js";
import { OAuthClient } from "./oauth.js";
import { OAuthConnections } from "./oauthConnections.js";
import { ProviderKeySweep } from "./providerKeys.js";
import { createHandler } from "./server.js";
import { SigningKeyService } from "./signingKeys.js";
import { ProfileFetcher } from "./userinfo.js";
import { VirtualKeyService } from "./virtualKeys.js";

const config = loadConfig();
const discovery = new OidcDiscovery({ issuerUrl: config.issuerUrl });
const accounts = new Accounts(config.database);

const store = new DrizzleStore(
  accounts.db,
  new KeyRing(config.masterKey, config.previousMasterKey),
);

const bifrost = new BifrostClient(config);
const virtualKeys = new VirtualKeyService(store, bifrost, config);
const signingKeys = new SigningKeyService(store);
const cleanup = new Cleanup(store, {
  reconcileProviderKeys: () =>
    new ProviderKeySweep({ bifrost, store, virtualKeys }).run(),
});

const refreshSigningKey = () =>
  void signingKeys.ensureFresh().catch((e: unknown) =>
    log("signing_key_failed", {
      error: e instanceof Error ? e.message : "unknown error",
    }),
  );
// Once the schema is there: the first signing key and the first cleanup. Both also run on a schedule below.
accounts.startMigrating(() => {
  refreshSigningKey();
  cleanup.start();
});

const upstreamUrls = { CONSTELLATION_MCP_URL: config.constellationMcpUrl };
const oauth = new OAuthClient({
  clientId: clientMetadataUrl(config.publicBaseUrl),
});
const connections = new OAuthConnections({ store, oauth });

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
  virtualKeys,
  internalVerifier: new InternalTokenVerifier(signingKeys),
  signingKeys,
  grants: new GrantService({ store, virtualKeys }),
  credentials: new CredentialService({
    store,
    bifrost,
    virtualKeys,
    allowedModels: config.allowedModels,
    oauth: connections,
    upstreamUrls,
  }),
  connect: new ConnectService({
    store,
    oauth,
    connections,
    upstreamUrls,
  }),
});
const server = createServer((req, res) => void handler(req, res));
server.listen(config.port, () =>
  log("listening", {
    version: config.version,
    port: config.port,
    summarizerCaller: config.serviceTokens.summarizer !== undefined,
  }),
);

// A key is also made on first use, so a failure here only delays the first token.
const rotation = setInterval(refreshSigningKey, 3_600_000);
rotation.unref();

shutdownOnSignal(server, {
  onClosed: () => {
    clearInterval(rotation);
    cleanup.stop();
    return accounts.close();
  },
});
