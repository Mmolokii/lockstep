import { listProjects } from "@lockstep/db/projects";
import { headers } from "next/headers";
import { withoutValues } from "../lib/log.ts";
import { getServer } from "../lib/server.ts";
import { SignIn, SignOut } from "./account.tsx";
import { ProjectNameForm } from "./project-name-form.tsx";

// Depends on who is asking, and on settings read at run time.
export const dynamic = "force-dynamic";

interface Props {
  searchParams: Promise<{ signin?: string | string[] }>;
}

export default async function Home({ searchParams }: Props) {
  const server = getServer();
  const user = await server?.auth.userFrom(await headers());
  const projects =
    server && user
      ? await withoutValues("listing projects", () => listProjects(server.db, user.id))
      : [];
  const failed = (await searchParams).signin === "failed";
  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-4 px-6 py-16">
      <h1 className="text-3xl font-semibold tracking-tight">Lockstep</h1>
      <p className="text-neutral-600 dark:text-neutral-400">
        A real-time collaborative code editor. Under active development.
      </p>
      {user !== undefined && (
        <>
          <p>
            Signed in as {user.name} ({user.githubLogin})
          </p>
          <SignOut />
          <section aria-labelledby="projects" className="flex flex-col gap-4 pt-4">
            <h2 id="projects" className="text-xl font-semibold">
              Projects
            </h2>
            {projects.length === 0 && <p>No projects yet. Create your first one.</p>}
            <ul className="flex flex-col gap-1">
              {projects.map((project) => (
                <li key={project.id} className="break-words">
                  <a href={`/projects/${project.id}`} className="underline">
                    {project.name}
                  </a>{" "}
                  ({project.role})
                </li>
              ))}
            </ul>
            <ProjectNameForm />
          </section>
        </>
      )}
      {server !== undefined && user === undefined && <SignIn failed={failed} />}
    </main>
  );
}
