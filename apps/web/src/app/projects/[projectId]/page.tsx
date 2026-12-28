import { listFiles } from "@lockstep/db/documents";
import { listLinks } from "@lockstep/db/links";
import { findProject, listMembers } from "@lockstep/db/projects";
import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { withoutValues } from "../../../lib/log.ts";
import { can } from "../../../lib/roles.ts";
import { getServer } from "../../../lib/server.ts";
import { isUuid } from "../../../lib/uuid.ts";
import { ProjectNameForm } from "../../project-name-form.tsx";
import { ShareLinks } from "./share-links.tsx";

export const metadata: Metadata = { title: "Project · Lockstep" };

interface Props {
  params: Promise<{ projectId: string }>;
}

export default async function ProjectPage({ params }: Props) {
  const { projectId } = await params;
  const server = getServer();
  const user = await server?.auth.userFrom(await headers());
  // The same for every ID, so it doesn't say which ones exist.
  if (server === undefined || user === undefined) redirect("/");
  if (!isUuid(projectId)) notFound();
  const { project, members, files, links } = await withoutValues("reading a project", async () => {
    const project = await findProject(server.db, { projectId, userId: user.id });
    if (project === undefined) return { project, members: [], files: [], links: [] };
    const [members, files, links] = await Promise.all([
      listMembers(server.db, projectId),
      listFiles(server.db, projectId),
      can(project.role, "links.manage") ? listLinks(server.db, projectId) : [],
    ]);
    return { project, members, files, links };
  });
  if (project === undefined) notFound();
  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-6 px-6 py-16">
      <a href="/" className="underline">
        All projects
      </a>
      <h1 className="text-3xl font-semibold tracking-tight break-words">{project.name}</h1>
      <p className="text-neutral-600 dark:text-neutral-400">
        Your role: {project.role}. File names arrive in a later milestone.
      </p>
      {can(project.role, "project.rename") && <ProjectNameForm project={project} />}
      {files.length > 0 && server.rooms !== undefined && (
        <section aria-labelledby="documents" className="flex flex-col gap-2">
          <h2 id="documents" className="text-xl font-semibold">
            Documents
          </h2>
          <ul className="flex flex-col gap-1">
            {files.map((id, i) => (
              <li key={id}>
                <a href={`/scratch?doc=${id}`} className="underline">
                  Document {i + 1}
                </a>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section aria-labelledby="members" className="flex flex-col gap-2">
        <h2 id="members" className="text-xl font-semibold">
          Members
        </h2>
        <ul className="flex flex-col gap-1">
          {members.map((member) => (
            <li key={member.userId}>
              {member.name} ({member.githubLogin}), {member.role}
            </li>
          ))}
        </ul>
      </section>
      {can(project.role, "links.manage") && <ShareLinks projectId={project.id} links={links} />}
    </main>
  );
}
