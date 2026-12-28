-- What each service may do in the database (RFC 0003, Database roles). Neither
-- role can log in: a deployment makes a login that is a member of one. Roles
-- belong to the whole Postgres server, so another database may have made them.
DO $$ BEGIN
  CREATE ROLE lockstep_web NOLOGIN;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  CREATE ROLE lockstep_sync NOLOGIN;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
END $$;--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO lockstep_web, lockstep_sync;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON users, sessions, accounts, verifications, rate_limits, projects, project_members TO lockstep_web;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON documents TO lockstep_web;--> statement-breakpoint
-- Only the columns it counts with, so it can't move a document to another project.
GRANT SELECT, UPDATE (last_seq, writer_epoch) ON documents TO lockstep_sync;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON doc_updates, doc_snapshots TO lockstep_sync;
