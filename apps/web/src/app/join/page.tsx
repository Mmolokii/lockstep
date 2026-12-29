import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { getServer } from "../../lib/server.ts";
import { Invitation } from "./invitation.tsx";

export const metadata: Metadata = { title: "Join a project · Lockstep" };

interface Props {
  searchParams: Promise<{ signin?: string | string[] }>;
}

/** Where a share link leads. The secret is after the `#`, so only the browser part can read it. */
export default async function JoinPage({ searchParams }: Props) {
  const server = getServer();
  if (server === undefined) notFound();
  const user = await server.auth.userFrom(await headers());
  return (
    <main className="mx-auto flex max-w-3xl flex-col items-start gap-4 px-6 py-16">
      <h1 className="text-3xl font-semibold tracking-tight">Join a project</h1>
      <Invitation
        signedInAs={user && `${user.name} (${user.githubLogin})`}
        signInFailed={(await searchParams).signin === "failed"}
      />
      <a href="/" className="underline">
        All projects
      </a>
    </main>
  );
}
