CREATE SCHEMA "app";
--> statement-breakpoint
CREATE SCHEMA "auth";
--> statement-breakpoint
CREATE TABLE "app"."access_grant" (
	"organization_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"role" text NOT NULL,
	"locales" text[],
	"granted_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "access_grant_organization_id_id_pk" PRIMARY KEY("organization_id","id"),
	CONSTRAINT "access_grant_role_check" CHECK ("app"."access_grant"."role" in ('owner', 'admin'))
);
--> statement-breakpoint
CREATE TABLE "app"."audit_entry" (
	"organization_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"actor_key" text NOT NULL,
	"action" text NOT NULL,
	"resource_type" text NOT NULL,
	"resource_id" uuid,
	"decision" text NOT NULL,
	"reason" text,
	"operation_id" uuid,
	"trace_id" text,
	"occurred_at" timestamp with time zone NOT NULL,
	CONSTRAINT "audit_entry_organization_id_id_pk" PRIMARY KEY("organization_id","id"),
	CONSTRAINT "audit_entry_decision_check" CHECK ("app"."audit_entry"."decision" in ('allowed', 'denied'))
);
--> statement-breakpoint
CREATE TABLE "app"."contact_message" (
	"organization_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"locale" text NOT NULL,
	"name" text,
	"email" text,
	"message" text,
	"received_at" timestamp with time zone NOT NULL,
	"erased_at" timestamp with time zone,
	CONSTRAINT "contact_message_organization_id_id_pk" PRIMARY KEY("organization_id","id"),
	CONSTRAINT "contact_message_locale_check" CHECK ("app"."contact_message"."locale" in ('en', 'pt-BR')),
	CONSTRAINT "contact_message_erasure_check" CHECK (("app"."contact_message"."erased_at" is null and "app"."contact_message"."name" is not null and "app"."contact_message"."email" is not null and "app"."contact_message"."message" is not null)
        or ("app"."contact_message"."erased_at" is not null and "app"."contact_message"."name" is null and "app"."contact_message"."email" is null and "app"."contact_message"."message" is null))
);
--> statement-breakpoint
CREATE TABLE "app"."contact_notification" (
	"organization_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"notified_at" timestamp with time zone NOT NULL,
	CONSTRAINT "contact_notification_organization_id_message_id_pk" PRIMARY KEY("organization_id","message_id")
);
--> statement-breakpoint
CREATE TABLE "app"."domain_event" (
	"organization_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"type" text NOT NULL,
	"version" integer NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"actor_type" text NOT NULL,
	"actor_id" text,
	"subject_type" text NOT NULL,
	"subject_id" uuid NOT NULL,
	"operation_id" uuid,
	"traceparent" text,
	"payload" jsonb NOT NULL,
	CONSTRAINT "domain_event_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "app"."operation" (
	"organization_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"actor_key" text NOT NULL,
	"action" text NOT NULL,
	"resource_type" text NOT NULL,
	"resource_id" uuid,
	"idempotency_key" uuid NOT NULL,
	"request_hash" text NOT NULL,
	"status" text NOT NULL,
	"response" jsonb,
	"result" jsonb,
	"created_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "operation_organization_id_id_pk" PRIMARY KEY("organization_id","id"),
	CONSTRAINT "operation_idempotency_key" UNIQUE("organization_id","actor_key","action","idempotency_key"),
	CONSTRAINT "operation_status_check" CHECK ("app"."operation"."status" in ('pending', 'succeeded', 'denied', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "app"."organization" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth"."account" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"user_id" text NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp with time zone,
	"refresh_token_expires_at" timestamp with time zone,
	"scope" text,
	"password" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth"."session" (
	"id" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"token" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"user_id" text NOT NULL,
	CONSTRAINT "session_token_unique" UNIQUE("token")
);
--> statement-breakpoint
CREATE TABLE "auth"."user" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"email" text NOT NULL,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_email_unique" UNIQUE("email")
);
--> statement-breakpoint
CREATE TABLE "auth"."verification" (
	"id" text PRIMARY KEY NOT NULL,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."access_grant" ADD CONSTRAINT "access_grant_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "app"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."audit_entry" ADD CONSTRAINT "audit_entry_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "app"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."contact_message" ADD CONSTRAINT "contact_message_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "app"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."contact_notification" ADD CONSTRAINT "contact_notification_organization_id_message_id_contact_message_organization_id_id_fk" FOREIGN KEY ("organization_id","message_id") REFERENCES "app"."contact_message"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."domain_event" ADD CONSTRAINT "domain_event_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "app"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."operation" ADD CONSTRAINT "operation_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "app"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth"."account" ADD CONSTRAINT "account_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "auth"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth"."session" ADD CONSTRAINT "session_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "auth"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "access_grant_user_idx" ON "app"."access_grant" USING btree ("organization_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "audit_entry_operation_idx" ON "app"."audit_entry" USING btree ("organization_id","operation_id","action","decision") WHERE "app"."audit_entry"."operation_id" is not null;--> statement-breakpoint
CREATE INDEX "contact_message_listing_idx" ON "app"."contact_message" USING btree ("organization_id","received_at","id");--> statement-breakpoint
CREATE INDEX "domain_event_subject_idx" ON "app"."domain_event" USING btree ("organization_id","subject_type","subject_id");--> statement-breakpoint
CREATE INDEX "operation_resource_idx" ON "app"."operation" USING btree ("organization_id","resource_type","resource_id");--> statement-breakpoint
CREATE INDEX "operation_created_idx" ON "app"."operation" USING btree ("action","created_at");--> statement-breakpoint
CREATE INDEX "account_user_idx" ON "auth"."account" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "session_user_idx" ON "auth"."session" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "verification_identifier_idx" ON "auth"."verification" USING btree ("identifier");