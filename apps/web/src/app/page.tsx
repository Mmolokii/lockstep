import { headers } from "next/headers";
import { getAuth } from "../lib/auth.ts";
import { SignIn, SignOut } from "./account.tsx";

// Depends on who is asking, and on settings read at run time.
export const dynamic = "force-dynamic";

interface Props {
  searchParams: Promise<{ signin?: string | string[] }>;
}

export default async function Home({ searchParams }: Props) {
  const auth = getAuth();
  const user = await auth?.userFrom(await headers());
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
        </>
      )}
      {auth !== undefined && user === undefined && <SignIn failed={failed} />}
    </main>
  );
}
