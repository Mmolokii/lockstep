import { DOCUMENT_KINDS, LINK_ROLES, ROLES } from "@lockstep/db/schema";
import { z } from "zod";
import { LINK_SECRET } from "./link-secret.ts";
import { hasHidden, MAX_NAME_LENGTH } from "./names.ts";

/** Projects one person can own. A design choice (RFC 0003), not a measurement. */
export const MAX_OWNED_PROJECTS = 20;
/** Documents in one project. A design choice too. */
export const MAX_DOCUMENTS = 200;
/** Share links in one project. A design choice too. */
export const MAX_LINKS = 20;

export const projectInput = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(MAX_NAME_LENGTH)
    .refine((name) => !hasHidden(name)),
});

export const documentInput = z.strictObject({ kind: z.enum(DOCUMENT_KINDS) });

export const linkInput = z.strictObject({
  role: z.enum(LINK_ROLES),
  /** Null for a link that doesn't expire. */
  expiresInDays: z.int().min(1).max(365).nullable(),
});

export const roleInput = z.strictObject({ role: z.enum(ROLES) });

/** For changes where the path says it all. */
export const emptyInput = z.strictObject({});

export const joinInput = z.strictObject({ secret: z.string().regex(LINK_SECRET) });
