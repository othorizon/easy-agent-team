CREATE TABLE "portal_app" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text NOT NULL,
	"logo" text NOT NULL,
	"login_url" text NOT NULL,
	"redirect_uri" text NOT NULL,
	"client_type" text NOT NULL,
	"secret" text NOT NULL,
	"requires_approval" boolean NOT NULL,
	"synced" boolean DEFAULT false NOT NULL,
	"retry_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "portal_oidc_state" (
	"key" text PRIMARY KEY NOT NULL,
	"model" text NOT NULL,
	"payload" jsonb NOT NULL,
	"expires_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "portal_app" ADD CONSTRAINT "portal_app_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "portal_oidc_expiry" ON "portal_oidc_state" USING btree ("expires_at");