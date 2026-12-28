// The database schema (RFC 0002 for documents, RFC 0003 for people). To change it: edit this file, then run
// `pnpm --filter @lockstep/db generate --name <what-changed>` and commit the
// new migration. Never edit a migration that has been merged.

import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  customType,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";

/** Raw bytes. Yjs updates and snapshots are stored exactly as encoded (v1 format). */
const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType: () => "bytea",
});

const time = (name: string) => timestamp(name, { withTimezone: true });
const createdAt = () => time("created_at").notNull().defaultNow();

export const projects = pgTable("projects", {
  id: uuid().primaryKey().defaultRandom(),
  name: text().notNull(),
  createdAt: createdAt(),
});

/** What a document holds: a project's file tree, or one file. */
export const DOCUMENT_KINDS = ["tree", "file"] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

export const documents = pgTable(
  "documents",
  {
    id: uuid().primaryKey(),
    /** Empty only for documents from before projects. Nobody can open those (RFC 0003). */
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
    kind: text({ enum: DOCUMENT_KINDS }),
    /** Sequence number of the newest row in `doc_updates`. Counts per document, so a gap means lost data. */
    lastSeq: bigint("last_seq", { mode: "number" }).notNull().default(0),
    /** Goes up each time a server takes the document over. A server holding an older epoch can't write. */
    writerEpoch: bigint("writer_epoch", { mode: "number" }).notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    index("documents_project_id_idx").on(t.projectId),
    check("documents_kind", sql`${t.kind} IN ('tree', 'file')`),
  ],
);

/** One row per flushed batch. */
export const docUpdates = pgTable(
  "doc_updates",
  {
    docId: uuid("doc_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    seq: bigint({ mode: "number" }).notNull(),
    update: bytea().notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.docId, t.seq] })],
);

/** The whole document as of `upto_seq`. Replaces the update rows up to there. */
export const docSnapshots = pgTable(
  "doc_snapshots",
  {
    docId: uuid("doc_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    uptoSeq: bigint("upto_seq", { mode: "number" }).notNull(),
    state: bytea().notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.docId, t.uptoSeq] })],
);

// The next four tables are better-auth's. Its field names are the keys here.
// It refuses to start without all of its columns, so the ones for what Lockstep
// decided not to keep are there too, with a check that they stay empty: GitHub's
// tokens, passwords, IP addresses and browsers. A mistake then fails the sign-in.

export const users = pgTable("users", {
  id: uuid().primaryKey().defaultRandom(),
  /** The name on their GitHub profile, or their username. */
  name: text().notNull(),
  /** Names can be copied; a GitHub username belongs to one account at a time. */
  githubLogin: text("github_login").notNull(),
  /** better-auth needs one. It's made from the GitHub ID and can't receive mail. */
  email: text().notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text(),
  createdAt: createdAt(),
  updatedAt: time("updated_at").notNull().defaultNow(),
});

export const sessions = pgTable(
  "sessions",
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** Not enough to sign in with: the cookie also carries an HMAC of it. */
    token: text().notNull().unique(),
    expiresAt: time("expires_at").notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    createdAt: createdAt(),
    updatedAt: time("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("sessions_user_id_idx").on(t.userId),
    check("sessions_not_kept", sql`num_nonnulls(${t.ipAddress}, ${t.userAgent}) = 0`),
  ],
);

/** Which GitHub account a user is. */
export const accounts = pgTable(
  "accounts",
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    providerId: text("provider_id").notNull(),
    /** GitHub's numeric ID. It never changes, unlike a username. */
    accountId: text("account_id").notNull(),
    scope: text(),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: time("access_token_expires_at"),
    refreshTokenExpiresAt: time("refresh_token_expires_at"),
    password: text(),
    createdAt: createdAt(),
    updatedAt: time("updated_at").notNull().defaultNow(),
  },
  (t) => [
    unique("accounts_provider_account_unique").on(t.providerId, t.accountId),
    index("accounts_user_id_idx").on(t.userId),
    check(
      "accounts_not_kept",
      sql`num_nonnulls(${t.accessToken}, ${t.refreshToken}, ${t.idToken}, ${t.accessTokenExpiresAt}, ${t.refreshTokenExpiresAt}, ${t.password}) = 0`,
    ),
  ],
);

/** A sign-in that has gone to GitHub and not come back yet. */
export const verifications = pgTable(
  "verifications",
  {
    id: uuid().primaryKey().defaultRandom(),
    identifier: text().notNull(),
    value: text().notNull(),
    expiresAt: time("expires_at").notNull(),
    createdAt: createdAt(),
    updatedAt: time("updated_at").notNull().defaultNow(),
  },
  (t) => [index("verifications_identifier_idx").on(t.identifier)],
);

/** Request counts, shared by every instance of `web` (src/rate-limit.ts). */
export const rateLimits = pgTable(
  "rate_limits",
  {
    /** An HMAC, because what's counted can be an IP address. */
    key: text().primaryKey(),
    count: integer().notNull(),
    resetAt: time("reset_at").notNull(),
  },
  (t) => [index("rate_limits_reset_at_idx").on(t.resetAt)],
);

export const ROLES = ["owner", "editor", "viewer"] as const;
export type Role = (typeof ROLES)[number];

/** Who can use a project. No row means no access. */
export const projectMembers = pgTable(
  "project_members",
  {
    /** Names this person's current access. A new role gets a new ID (RFC 0003). */
    grantId: uuid("grant_id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text({ enum: ROLES }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("project_members_project_user_unique").on(t.projectId, t.userId),
    index("project_members_user_id_idx").on(t.userId),
    check("project_members_role", sql`${t.role} IN ('owner', 'editor', 'viewer')`),
  ],
);
