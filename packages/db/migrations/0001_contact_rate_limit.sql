CREATE UNLOGGED TABLE "app"."contact_rate_limit" (
	"client_key" text PRIMARY KEY NOT NULL,
	"hits" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "contact_rate_limit_key_check" CHECK ("app"."contact_rate_limit"."client_key" ~ '^[0-9a-f]{64}$')
);
