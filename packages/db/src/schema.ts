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
  jsonb,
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
    /** Empty for documents from before projects, which nobody can open (RFC 0003), and the smoke test's (ADR 0021). */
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

/** What a share link can give: never owner. */
export const LINK_ROLES = ["editor", "viewer"] as const satisfies readonly Role[];
export type LinkRole = (typeof LINK_ROLES)[number];

/** Links that let people join a project. A revoked one is deleted (RFC 0003). */
export const shareLinks = pgTable(
  "share_links",
  {
    id: uuid().primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    role: text({ enum: LINK_ROLES }).notNull(),
    /** SHA-256 of the secret, in base64url. The secret itself isn't kept anywhere. */
    tokenHash: text("token_hash").notNull().unique(),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    /** Nobody can join after this. Empty means it doesn't expire. */
    expiresAt: time("expires_at"),
  },
  (t) => [
    index("share_links_project_id_idx").on(t.projectId),
    check("share_links_role", sql`${t.role} IN ('editor', 'viewer')`),
    // A secret is 22 characters, so storing one by mistake fails.
    check("share_links_hashed", sql`length(${t.tokenHash}) = 43`),
  ],
);

/** People an owner removed. No link lets them back in. */
export const projectBlocks = pgTable(
  "project_blocks",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.userId] })],
);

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
    /** The link this access came from, and ends with. Empty if an owner decided it. */
    linkId: uuid("link_id").references(() => shareLinks.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [
    unique("project_members_project_user_unique").on(t.projectId, t.userId),
    index("project_members_user_id_idx").on(t.userId),
    index("project_members_link_id_idx").on(t.linkId),
    check("project_members_role", sql`${t.role} IN ('owner', 'editor', 'viewer')`),
    check("project_members_link_role", sql`${t.linkId} IS NULL OR ${t.role} <> 'owner'`),
  ],
);

/** Why someone's access ended: they left or were removed, got another role, or the project is gone. */
export const END_REASONS = ["removed", "changed", "deleted"] as const;
export type EndReason = (typeof END_REASONS)[number];

/**
 * Access that has ended, for the sync server to read (RFC 0003). It outlives
 * the project, so nothing here refers to one. Rows are deleted after a day.
 */
export const endedGrants = pgTable(
  "ended_grants",
  {
    grantId: uuid("grant_id").primaryKey(),
    reason: text({ enum: END_REASONS }).notNull(),
    /** Not `now()`, which is when the transaction began: it may have waited for a lock since. */
    endedAt: time("ended_at").notNull().default(sql`clock_timestamp()`),
  },
  (t) => [
    index("ended_grants_ended_at_idx").on(t.endedAt),
    check("ended_grants_reason", sql`${t.reason} IN ('removed', 'changed', 'deleted')`),
  ],
);

/** What the audit log records. The part before the dot says what the target is. */
export type AuditAction =
  | "project.created"
  | "project.renamed"
  | "project.deleted"
  | "member.joined"
  | "member.left"
  | "member.removed"
  | "member.role-changed"
  | "member.unblocked"
  | "link.created"
  | "link.revoked";

/** Only roles and IDs: no names, contents, addresses or link secrets (RFC 0003). */
export interface AuditDetails {
  /** The role someone got or had, or that a link gives. */
  readonly role?: Role;
  /** For a new role: the one before. */
  readonly from?: Role;
  /** The link this happened by. */
  readonly linkId?: string;
}

/**
 * Who did what in a project (RFC 0003). `web` can only add and read, so a bug
 * there can't rewrite it. It outlives the project and the people, so nothing
 * here refers to one.
 */
export const auditLog = pgTable(
  "audit_log",
  {
    /** In the order things happened within a project, because each change locks the project first. */
    id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    projectId: uuid("project_id").notNull(),
    actorId: uuid("actor_id").notNull(),
    action: text().$type<AuditAction>().notNull(),
    targetType: text("target_type").notNull(),
    targetId: uuid("target_id").notNull(),
    details: jsonb().$type<AuditDetails>().notNull(),
    /** Not `now()`, which is when the transaction began: it may have waited for a lock since. */
    createdAt: time("created_at").notNull().default(sql`clock_timestamp()`),
  },
  (t) => [index("audit_log_project_id_idx").on(t.projectId, t.id)],
);
