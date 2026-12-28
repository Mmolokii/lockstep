import { DOCUMENT_KINDS } from "@lockstep/db/schema";
import { z } from "zod";

export const MAX_NAME_LENGTH = 100;
/** Projects one person can own. A design choice (RFC 0003), not a measurement. */
export const MAX_OWNED_PROJECTS = 20;
/** Documents in one project. A design choice too. */
export const MAX_DOCUMENTS = 200;

// Control characters, and the ones that reorder text, which could make one name look like another.
const HIDDEN = /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u;

export const projectInput = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(MAX_NAME_LENGTH)
    .refine((name) => !HIDDEN.test(name)),
});

export const documentInput = z.strictObject({ kind: z.enum(DOCUMENT_KINDS) });
