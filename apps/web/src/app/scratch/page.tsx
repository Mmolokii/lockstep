import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { isDocId, issuerFromEnv } from "../../lib/room-token.ts";
import { ScratchEditor } from "./scratch-editor.tsx";

export const metadata: Metadata = { title: "Scratch · Lockstep" };

interface Props {
  searchParams: Promise<{ doc?: string | string[] }>;
}

/**
 * `/scratch` is one document kept in this browser only (M2).
 * `/scratch?doc=<uuid>` is a shared room: the same local-first doc, also
 * synced through the sync server with everyone who opens the link (#46).
 */
export default async function ScratchPage({ searchParams }: Props) {
  const { doc } = await searchParams;
  if (doc !== undefined && !isDocId(doc)) notFound();
  // Read per request: whether anonymous rooms are on is a runtime setting.
  const syncUrl = doc === undefined ? undefined : issuerFromEnv(process.env)?.syncUrl;
  return (
    <main className="mx-auto flex h-dvh max-w-5xl flex-col gap-3 px-4 py-6">
      <h1 className="text-xl font-semibold tracking-tight">Scratch</h1>
      <p className="text-sm text-neutral-600 dark:text-neutral-400">
        {doc === undefined
          ? "Saved in this browser only. Edits survive a reload and work offline."
          : syncUrl === undefined
            ? "Shared rooms are off on this server, so this document is saved in this browser only."
            : "Shared: everyone with this link edits the same document. Edits work offline and sync when you're back."}
      </p>
      <ScratchEditor
        key={doc ?? "local"}
        room={doc === undefined || syncUrl === undefined ? undefined : { docId: doc, syncUrl }}
      />
    </main>
  );
}
