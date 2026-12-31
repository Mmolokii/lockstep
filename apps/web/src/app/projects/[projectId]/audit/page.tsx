import { listAudit } from "@lockstep/db/audit";
import { findProject } from "@lockstep/db/projects";
import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { AUDIT_PAGE, auditPosition, auditTime, describeEntry } from "../../../../lib/audit.ts";
import { withoutValues } from "../../../../lib/log.ts";
import { can } from "../../../../lib/roles.ts";
import { getServer } from "../../../../lib/server.ts";
import { isUuid } from "../../../../lib/uuid.ts";

export const metadata: Metadata = { title: "Audit log · Lockstep" };

interface Props {
  params: Promise<{ projectId: string }>;
  searchParams: Promise<{ before?: string | string[] }>;
}

/** Who did what in a project. For its owners; to anyone else this page doesn't exist. */
export default async function AuditPage({ params, searchParams }: Props) {
  const { projectId } = await params;
  const before = auditPosition((await searchParams).before);
  const server = getServer();
  const user = await server?.auth.userFrom(await headers());
  if (server === undefined || user === undefined) redirect("/");
  if (!isUuid(projectId)) notFound();
  const found = await withoutValues("reading an audit log", async () => {
    const project = await findProject(server.db, { projectId, userId: user.id });
    if (project === undefined || !can(project.role, "audit.read")) return undefined;
    // One more than fits, to know whether there are older ones.
    const entries = await listAudit(server.db, { projectId, before, limit: AUDIT_PAGE + 1 });
    return { project, entries };
  });
  if (found === undefined) notFound();
  const entries = found.entries.slice(0, AUDIT_PAGE);
  const last = found.entries.length > AUDIT_PAGE ? entries.at(-1) : undefined;
  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-6 px-6 py-16">
      <a href={`/projects/${projectId}`} className="underline">
        Back to the project
      </a>
      <h1 className="text-3xl font-semibold tracking-tight break-words">
        Audit log of {found.project.name}
      </h1>
      <p className="text-neutral-600 dark:text-neutral-400">
        Changes to the project, its members and its links, newest first. Edits to documents aren't
        listed. Only owners see this, and nobody can change it here.
      </p>
      {entries.length === 0 ? (
        <p>{before === undefined ? "Nothing recorded yet." : "Nothing older."}</p>
      ) : (
        <ol className="flex flex-col gap-2">
          {entries.map((entry) => (
            <li key={entry.id} className="flex flex-col break-words sm:flex-row sm:gap-4">
              <time
                dateTime={entry.createdAt.toISOString()}
                className="shrink-0 text-neutral-600 tabular-nums dark:text-neutral-400"
              >
                {auditTime(entry.createdAt)}
              </time>
              <span className="min-w-0">{describeEntry(entry)}</span>
            </li>
          ))}
        </ol>
      )}
      <nav aria-label="Pages" className="flex gap-4">
        {before !== undefined && (
          <a href={`/projects/${projectId}/audit`} className="underline">
            Newest
          </a>
        )}
        {last && (
          <a href={`/projects/${projectId}/audit?before=${last.id}`} className="underline">
            Older
          </a>
        )}
      </nav>
    </main>
  );
}
