CREATE TABLE "ended_grants" (
	"grant_id" uuid PRIMARY KEY NOT NULL,
	"reason" text NOT NULL,
	"ended_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "ended_grants_reason" CHECK ("ended_grants"."reason" IN ('removed', 'changed', 'deleted'))
);
--> statement-breakpoint
CREATE INDEX "ended_grants_ended_at_idx" ON "ended_grants" USING btree ("ended_at");--> statement-breakpoint
-- No UPDATE: access that ended never comes back. The sync server only looks.
GRANT SELECT, INSERT, DELETE ON ended_grants TO lockstep_web;--> statement-breakpoint
GRANT SELECT ON ended_grants TO lockstep_sync;
