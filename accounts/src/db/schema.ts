import { sql } from "drizzle-orm";
import {
  boolean,
  customType,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";

// Table and column names are quoted PascalCase, exactly as in docs/phase4-api.md §8.

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => "bytea",
});

/** UTC wall-clock time without a zone; the column default and every write use UTC. */
const utcNow = sql`(now() AT TIME ZONE 'UTC')`;
const utcTimestamp = (name: string) =>
  timestamp(name).notNull().default(utcNow);

export const principals = pgTable("Principals", {
  id: uuid("Id")
    .primaryKey()
    .default(sql`gen_random_uuid()`),
  subject: text("Subject").notNull().unique(),
  displayName: text("DisplayName"),
  profileCheckedAt: timestamp("ProfileCheckedAt"),
  createdAt: utcTimestamp("CreatedAt"),
  lastSeenAt: utcTimestamp("LastSeenAt"),
});

export const apiKeyCredentials = pgTable(
  "ApiKeyCredentials",
  {
    id: uuid("Id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    ownerId: uuid("OwnerId")
      .notNull()
      .references(() => principals.id, { onDelete: "cascade" }),
    connectorId: text("ConnectorId").notNull(),
    ciphertext: bytea("Ciphertext").notNull(),
    nonce: bytea("Nonce").notNull(),
    keyVersion: integer("KeyVersion").notNull(),
    bifrostProviderKeyId: text("BifrostProviderKeyId"),
    createdAt: utcTimestamp("CreatedAt"),
    updatedAt: utcTimestamp("UpdatedAt"),
  },
  (t) => [
    unique("ApiKeyCredentials_OwnerId_ConnectorId_key").on(
      t.ownerId,
      t.connectorId,
    ),
  ],
);

export const grants = pgTable(
  "Grants",
  {
    id: uuid("Id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    credentialId: uuid("CredentialId")
      .notNull()
      .references(() => apiKeyCredentials.id, { onDelete: "cascade" }),
    // NULL grants to everyone.
    granteeId: uuid("GranteeId").references(() => principals.id, {
      onDelete: "cascade",
    }),
    createdAt: utcTimestamp("CreatedAt"),
  },
  (t) => [
    unique("Grants_CredentialId_GranteeId_key")
      .on(t.credentialId, t.granteeId)
      .nullsNotDistinct(),
  ],
);

export const oauthConnections = pgTable(
  "OAuthConnections",
  {
    id: uuid("Id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    ownerId: uuid("OwnerId")
      .notNull()
      .references(() => principals.id, { onDelete: "cascade" }),
    connectorId: text("ConnectorId").notNull(),
    ciphertext: bytea("Ciphertext").notNull(),
    nonce: bytea("Nonce").notNull(),
    keyVersion: integer("KeyVersion").notNull(),
    issuer: text("Issuer").notNull(),
    tokenEndpoint: text("TokenEndpoint").notNull(),
    resource: text("Resource").notNull(),
    clientId: text("ClientId").notNull(),
    revocationEndpoint: text("RevocationEndpoint"),
    accessTokenExpiresAt: timestamp("AccessTokenExpiresAt"),
    // "active" or "needs_reconnect"
    status: text("Status").notNull(),
    createdAt: utcTimestamp("CreatedAt"),
    updatedAt: utcTimestamp("UpdatedAt"),
  },
  (t) => [
    unique("OAuthConnections_OwnerId_ConnectorId_key").on(
      t.ownerId,
      t.connectorId,
    ),
  ],
);

export const oauthPending = pgTable("OAuthPending", {
  // SHA-256 of the state value
  stateHash: bytea("StateHash").primaryKey(),
  principalId: uuid("PrincipalId")
    .notNull()
    .references(() => principals.id, { onDelete: "cascade" }),
  connectorId: text("ConnectorId").notNull(),
  verifierCiphertext: bytea("VerifierCiphertext").notNull(),
  nonce: bytea("Nonce").notNull(),
  keyVersion: integer("KeyVersion").notNull(),
  issuer: text("Issuer").notNull(),
  // The server's authorization_response_iss_parameter_supported at start: then an authorization response without `iss` is refused.
  issRequired: boolean("IssRequired").notNull(),
  tokenEndpoint: text("TokenEndpoint").notNull(),
  resource: text("Resource").notNull(),
  revocationEndpoint: text("RevocationEndpoint"),
  expiresAt: timestamp("ExpiresAt").notNull(),
  usedAt: timestamp("UsedAt"),
});

export const virtualKeys = pgTable("VirtualKeys", {
  principalId: uuid("PrincipalId")
    .primaryKey()
    .references(() => principals.id),
  bifrostVirtualKeyId: text("BifrostVirtualKeyId").notNull(),
  ciphertext: bytea("Ciphertext").notNull(),
  nonce: bytea("Nonce").notNull(),
  keyVersion: integer("KeyVersion").notNull(),
  // NULL while deactivated
  pinnedProviderKeyId: text("PinnedProviderKeyId"),
  createdAt: utcTimestamp("CreatedAt"),
  updatedAt: utcTimestamp("UpdatedAt"),
});

export const signingKeys = pgTable("SigningKeys", {
  kid: text("Kid").primaryKey(),
  // Ed25519 public key only; the private half exists in memory and nowhere else.
  publicJwk: jsonb("PublicJwk").$type<Record<string, string>>().notNull(),
  notBefore: timestamp("NotBefore").notNull(),
  expiresAt: timestamp("ExpiresAt").notNull(),
  createdAt: utcTimestamp("CreatedAt"),
});
