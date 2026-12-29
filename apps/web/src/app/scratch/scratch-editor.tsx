"use client";

import type { Editor, Theme } from "@lockstep/editor";
import type { SyncClient } from "@lockstep/sync-client";
import { useEffect, useRef, useState } from "react";
import { noteUnsaved, onSignedOut, roomCopyName } from "../../lib/local-copies.ts";
import { openLocalDoc } from "../../lib/local-doc.ts";
import { pageNonce } from "../../lib/page-nonce.ts";
import { fetchRoomToken, isReadOnly, statusLabel } from "../../lib/room.ts";
import { ShareButton } from "./share-button.tsx";

const DOC_NAME = "scratch";
const FILENAME = "scratch.ts";

/** A shared room: its document ID and the sync server to reach it on. */
export interface Room {
  docId: string;
  syncUrl: string;
  /** The person was a viewer when the page loaded. The sync server says so if that changes. */
  readOnly: boolean;
}

interface Props {
  room?: Room | undefined;
  /** Offers to start a shared document. */
  canShare: boolean;
}

export function ScratchEditor({ room, canShare }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<Editor | null>(null);
  const [theme, setTheme] = useState<Theme>("light");
  const [ready, setReady] = useState(false);
  const [status, setStatus] = useState<string | undefined>(room ? "Connecting" : undefined);

  useEffect(() => {
    const parent = host.current;
    if (!parent) return;
    // A room keeps its own local copy, so it works offline and across tabs too.
    const local = openLocalDoc(room ? roomCopyName(room.docId) : DOC_NAME);
    const initialTheme: Theme = matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
    let cancelled = false;
    let readOnly = room?.readOnly ?? false;
    let client: SyncClient | undefined;
    let stopListening: (() => void) | undefined;

    // The editor is loaded on demand so the rest of the app doesn't ship it.
    Promise.all([import("@lockstep/editor"), local.whenLoaded]).then(([{ createEditor }]) => {
      if (cancelled) return;
      editor.current = createEditor({
        parent,
        ytext: local.text,
        filename: FILENAME,
        theme: initialTheme,
        readOnly,
        label: FILENAME,
        cspNonce: pageNonce(),
      });
      setTheme(initialTheme);
      setReady(true);
    });

    // In a room, the sync client loads after the stored state (so what's in
    // IndexedDB counts as pending until the server acknowledges it), and
    // only here: plain /scratch never downloads it.
    if (room) {
      // Until the server confirms it, assume the stored copy holds something new.
      noteUnsaved(room.docId, true);
      stopListening = onSignedOut(() => {
        stopListening?.();
        client?.destroy();
        // Frees the stored copy too, which the other tab is waiting to delete.
        location.replace("/");
      });
      Promise.all([import("@lockstep/sync-client"), local.whenLoaded]).then(([{ SyncClient }]) => {
        if (cancelled) return;
        client = new SyncClient({
          url: room.syncUrl,
          docId: room.docId,
          doc: local.doc,
          token: () => fetchRoomToken(room.docId),
        });
        let confirmed = false;
        let unsaved = true;
        client.subscribe((state) => {
          setStatus(statusLabel(state));
          readOnly = isReadOnly(state, readOnly);
          editor.current?.setReadOnly(readOnly);
          confirmed ||= state.status === "synced";
          const now = !confirmed || state.pending > 0;
          if (now !== unsaved) noteUnsaved(room.docId, now);
          unsaved = now;
        });
        setStatus(statusLabel(client.state));
        client.connect();
      });
    }

    return () => {
      cancelled = true;
      stopListening?.();
      client?.destroy();
      editor.current?.destroy();
      editor.current = null;
      void local.destroy();
    };
  }, [room]);

  const toggleTheme = () => {
    const next: Theme = theme === "dark" ? "light" : "dark";
    editor.current?.setTheme(next);
    setTheme(next);
  };

  return (
    <section className="flex min-h-0 flex-1 flex-col gap-2" aria-label="Editor">
      <div className="flex items-center justify-between text-sm">
        <span className="font-mono text-neutral-600 dark:text-neutral-400">{FILENAME}</span>
        {status !== undefined && (
          <output aria-live="polite" className="text-neutral-600 dark:text-neutral-400">
            {status}
          </output>
        )}
        {room === undefined && canShare && <ShareButton />}
        <button
          type="button"
          onClick={toggleTheme}
          disabled={!ready}
          aria-pressed={theme === "dark"}
          className="rounded border border-neutral-300 px-3 py-1 hover:bg-neutral-100 disabled:opacity-50 dark:border-neutral-700 dark:hover:bg-neutral-800"
        >
          Dark theme
        </button>
      </div>
      <div
        ref={host}
        aria-busy={!ready}
        className="min-h-0 flex-1 overflow-auto rounded border border-neutral-300 dark:border-neutral-700 [&_.cm-editor]:h-full"
      />
    </section>
  );
}
