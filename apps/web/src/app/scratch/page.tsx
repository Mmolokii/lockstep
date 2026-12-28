import { findDocumentAccess } from "@lockstep/db/documents";
import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { withoutValues } from "../../lib/log.ts";
import { can } from "../../lib/roles.ts";
import { getServer } from "../../lib/server.ts";
import { isUuid } from "../../lib/uuid.ts";
import { type Room, ScratchEditor } from "./scratch-editor.tsx";

export const metadata: Metadata = { title: "Scratch · Lockstep" };

interface Props {
  searchParams: Promise<{ doc?: string | string[] }>;
}

/**
 * `/scratch` is one document kept in this browser only (M2).
 * `/scratch?doc=<uuid>` is a project's document: the same local-first doc,
 * also synced through the sync server with the project's other members.
 */
export default async function ScratchPage({ searchParams }: Props) {
  const { doc } = await searchParams;
  const server = getServer();
  const user = await server?.auth.userFrom(await headers());
  const syncUrl = server?.rooms?.syncUrl;
  let room: Room | undefined;
  if (doc !== undefined) {
    if (!isUuid(doc) || server === undefined || syncUrl === undefined) notFound();
    // The same for every ID, so it doesn't say which ones exist.
    if (user === undefined) redirect("/");
    const access = await withoutValues("reading a document's access", () =>
      findDocumentAccess(server.db, { docId: doc, userId: user.id }),
    );
    if (access === undefined || !can(access.role, "project.read")) notFound();
    room = { docId: doc, syncUrl, readOnly: !can(access.role, "files.edit") };
  }
  return (
    <main className="mx-auto flex h-dvh max-w-5xl flex-col gap-3 px-4 py-6">
      <h1 className="text-xl font-semibold tracking-tight">Scratch</h1>
      <p className="text-sm text-neutral-600 dark:text-neutral-400">
        {room === undefined
          ? "Saved in this browser only. Edits survive a reload and work offline."
          : room.readOnly
            ? "Shared: you can read this document as it changes, but not edit it."
            : "Shared: everyone in the project edits the same document. Edits work offline and sync when you're back."}
        {room === undefined && syncUrl !== undefined && user === undefined && (
          <>
            {" "}
            <a href="/" className="underline">
              Sign in to share a document
            </a>
          </>
        )}
      </p>
      <ScratchEditor
        key={room?.docId ?? "local"}
        room={room}
        canShare={syncUrl !== undefined && user !== undefined}
      />
    </main>
  );
}
