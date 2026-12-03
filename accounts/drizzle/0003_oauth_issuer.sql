ALTER TABLE "OAuthConnections" ADD COLUMN "Issuer" text NOT NULL;--> statement-breakpoint
ALTER TABLE "OAuthPending" ADD COLUMN "Issuer" text NOT NULL;--> statement-breakpoint
ALTER TABLE "OAuthPending" ADD COLUMN "IssRequired" boolean NOT NULL;