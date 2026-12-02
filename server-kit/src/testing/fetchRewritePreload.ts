// Preloaded into a service child process by tests (`node --import`). Config requires https issuer and JWKS URLs, so
// this redirects fetches for the placeholder https origin (TEST_FETCH_FROM) to a local http server (TEST_FETCH_TO).
import { rewriteFetch } from "./server.js";

const from = process.env.TEST_FETCH_FROM;
const to = process.env.TEST_FETCH_TO;

if (from && to) rewriteFetch(from, to);
