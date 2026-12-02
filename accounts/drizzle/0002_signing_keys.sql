CREATE TABLE "SigningKeys" (
	"Kid" text PRIMARY KEY NOT NULL,
	"PublicJwk" jsonb NOT NULL,
	"NotBefore" timestamp NOT NULL,
	"ExpiresAt" timestamp NOT NULL,
	"CreatedAt" timestamp DEFAULT (now() AT TIME ZONE 'UTC') NOT NULL
);
