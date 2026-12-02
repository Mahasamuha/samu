CREATE TABLE "ApiKeyCredentials" (
	"Id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"OwnerId" uuid NOT NULL,
	"ConnectorId" text NOT NULL,
	"Ciphertext" "bytea" NOT NULL,
	"Nonce" "bytea" NOT NULL,
	"KeyVersion" integer NOT NULL,
	"BifrostProviderKeyId" text,
	"CreatedAt" timestamp DEFAULT (now() AT TIME ZONE 'UTC') NOT NULL,
	"UpdatedAt" timestamp DEFAULT (now() AT TIME ZONE 'UTC') NOT NULL,
	CONSTRAINT "ApiKeyCredentials_OwnerId_ConnectorId_key" UNIQUE("OwnerId","ConnectorId")
);
--> statement-breakpoint
CREATE TABLE "Grants" (
	"Id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"CredentialId" uuid NOT NULL,
	"GranteeId" uuid,
	"CreatedAt" timestamp DEFAULT (now() AT TIME ZONE 'UTC') NOT NULL,
	CONSTRAINT "Grants_CredentialId_GranteeId_key" UNIQUE NULLS NOT DISTINCT("CredentialId","GranteeId")
);
--> statement-breakpoint
CREATE TABLE "OAuthConnections" (
	"Id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"OwnerId" uuid NOT NULL,
	"ConnectorId" text NOT NULL,
	"Ciphertext" "bytea" NOT NULL,
	"Nonce" "bytea" NOT NULL,
	"KeyVersion" integer NOT NULL,
	"TokenEndpoint" text NOT NULL,
	"Resource" text NOT NULL,
	"ClientId" text NOT NULL,
	"RevocationEndpoint" text,
	"AccessTokenExpiresAt" timestamp,
	"Status" text NOT NULL,
	"CreatedAt" timestamp DEFAULT (now() AT TIME ZONE 'UTC') NOT NULL,
	"UpdatedAt" timestamp DEFAULT (now() AT TIME ZONE 'UTC') NOT NULL,
	CONSTRAINT "OAuthConnections_OwnerId_ConnectorId_key" UNIQUE("OwnerId","ConnectorId")
);
--> statement-breakpoint
CREATE TABLE "OAuthPending" (
	"StateHash" "bytea" PRIMARY KEY NOT NULL,
	"PrincipalId" uuid NOT NULL,
	"ConnectorId" text NOT NULL,
	"VerifierCiphertext" "bytea" NOT NULL,
	"Nonce" "bytea" NOT NULL,
	"KeyVersion" integer NOT NULL,
	"TokenEndpoint" text NOT NULL,
	"Resource" text NOT NULL,
	"RevocationEndpoint" text,
	"ExpiresAt" timestamp NOT NULL,
	"UsedAt" timestamp
);
--> statement-breakpoint
CREATE TABLE "Principals" (
	"Id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"Subject" text NOT NULL,
	"DisplayName" text,
	"CreatedAt" timestamp DEFAULT (now() AT TIME ZONE 'UTC') NOT NULL,
	"LastSeenAt" timestamp DEFAULT (now() AT TIME ZONE 'UTC') NOT NULL,
	CONSTRAINT "Principals_Subject_unique" UNIQUE("Subject")
);
--> statement-breakpoint
CREATE TABLE "VirtualKeys" (
	"PrincipalId" uuid PRIMARY KEY NOT NULL,
	"BifrostVirtualKeyId" text NOT NULL,
	"Ciphertext" "bytea" NOT NULL,
	"Nonce" "bytea" NOT NULL,
	"KeyVersion" integer NOT NULL,
	"PinnedProviderKeyId" text,
	"CreatedAt" timestamp DEFAULT (now() AT TIME ZONE 'UTC') NOT NULL,
	"UpdatedAt" timestamp DEFAULT (now() AT TIME ZONE 'UTC') NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ApiKeyCredentials" ADD CONSTRAINT "ApiKeyCredentials_OwnerId_Principals_Id_fk" FOREIGN KEY ("OwnerId") REFERENCES "public"."Principals"("Id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Grants" ADD CONSTRAINT "Grants_CredentialId_ApiKeyCredentials_Id_fk" FOREIGN KEY ("CredentialId") REFERENCES "public"."ApiKeyCredentials"("Id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "Grants" ADD CONSTRAINT "Grants_GranteeId_Principals_Id_fk" FOREIGN KEY ("GranteeId") REFERENCES "public"."Principals"("Id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "OAuthConnections" ADD CONSTRAINT "OAuthConnections_OwnerId_Principals_Id_fk" FOREIGN KEY ("OwnerId") REFERENCES "public"."Principals"("Id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "OAuthPending" ADD CONSTRAINT "OAuthPending_PrincipalId_Principals_Id_fk" FOREIGN KEY ("PrincipalId") REFERENCES "public"."Principals"("Id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "VirtualKeys" ADD CONSTRAINT "VirtualKeys_PrincipalId_Principals_Id_fk" FOREIGN KEY ("PrincipalId") REFERENCES "public"."Principals"("Id") ON DELETE no action ON UPDATE no action;