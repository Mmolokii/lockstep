import { type DocumentAccess, findDocumentAccess } from "@lockstep/db/documents";
import { findProject, type ProjectSummary } from "@lockstep/db/projects";
import type { z } from "zod";
import type { User } from "./auth.ts";
import { logEvent } from "./log.ts";
import { type Action, can } from "./roles.ts";
import type { TokenIssuer } from "./room-token.ts";
import { getServer, type Server } from "./server.ts";
import { isUuid } from "./uuid.ts";

const MAX_BODY_BYTES = 16 * 1024;

export interface Change<T> {
  readonly server: Server;
  readonly user: User;
  readonly body: T;
}

interface Rules<T> {
  /** Requests per person. Routes with the same name share a count. */
  readonly limit: { readonly name: string; readonly window: number; readonly max: number };
  readonly body: z.ZodType<T>;
}

/** The IDs in the path, as sent. */
type Params = Readonly<{ projectId?: string; docId?: string; linkId?: string; userId?: string }>;
type Context = { params: Promise<Params> };

/** Refused, with a status and a reason that's safe to show. */
const refuse = (status: number, error: string, headers?: HeadersInit) =>
  Response.json({ error }, { status, ...(headers && { headers }) });

/**
 * Every route that changes something is made by `change`, `changeProject` or
 * `changeDocument`, which check the request before the route's own code sees it (RFC 0003).
 * routes.test.ts fails for one that isn't.
 */
export function change<T>(rules: Rules<T>, run: (change: Change<T>) => Promise<Response>) {
  return (request: Request) => checked(rules, request, run);
}

/** For routes under /projects/[projectId]: also checks that the person may do `action` there. */
export function changeProject<T>(
  action: Action,
  rules: Rules<T>,
  run: (
    change: Change<T> & { readonly project: ProjectSummary; readonly params: Params },
  ) => Promise<Response>,
) {
  return (request: Request, context: Context) =>
    checked(rules, request, async (change) => {
      const params = await context.params;
      const { projectId } = params;
      const project = isUuid(projectId)
        ? await findProject(change.server.db, { projectId, userId: change.user.id })
        : undefined;
      // The same answer whether it exists or not, so IDs can't be tested.
      if (project === undefined) return refuse(404, "not found");
      if (!can(project.role, action)) return refuse(403, "your role doesn't allow this");
      return run({ ...change, project, params });
    });
}

interface ChangeDocument<T> extends Change<T> {
  readonly rooms: TokenIssuer;
  readonly docId: string;
  readonly access: DocumentAccess;
}

/** For routes under /rooms/[docId]: the document's own project decides, whatever the request says. */
export function changeDocument<T>(
  action: Action,
  rules: Rules<T>,
  run: (change: ChangeDocument<T>) => Promise<Response>,
) {
  return (request: Request, context: Context) =>
    checked(rules, request, async (change) => {
      const { rooms, db } = change.server;
      const { docId } = await context.params;
      if (rooms === undefined || !isUuid(docId)) return refuse(404, "not found");
      const access = await findDocumentAccess(db, { docId, userId: change.user.id });
      if (access === undefined) return refuse(404, "not found");
      if (!can(access.role, action)) return refuse(403, "your role doesn't allow this");
      return run({ ...change, rooms, docId, access });
    });
}

async function checked<T>(
  { limit, body }: Rules<T>,
  request: Request,
  run: (change: Change<T>) => Promise<Response>,
): Promise<Response> {
  const server = getServer();
  if (server === undefined) return refuse(404, "sign-in is off");
  // Browsers always send Origin on these requests, so another site can't use a visitor's session.
  if (request.headers.get("origin") !== server.origin) return refuse(403, "wrong origin");
  const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") return refuse(415, "send JSON");
  try {
    const user = await server.auth.userFrom(request.headers);
    if (user === undefined) return refuse(401, "sign in first");
    const { allowed, retryAfter } = await server.limit(`${limit.name}:${user.id}`, limit);
    if (!allowed) {
      return refuse(429, "too many requests", { "retry-after": String(retryAfter) });
    }
    const text = await readText(request);
    if (text === undefined) return refuse(413, "too large");
    const input = body.safeParse(parseJson(text));
    if (!input.success) return refuse(400, "invalid input");
    return await run({ server, user, body: input.data });
  } catch (error) {
    logEvent("error", "a change failed", error);
    return refuse(500, "something went wrong");
  }
}

/** The body, or undefined once it's over the limit, without reading the rest. */
async function readText(request: Request): Promise<string | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
