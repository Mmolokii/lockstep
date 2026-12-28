"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { uuidV4 } from "../../lib/uuid.ts";
import { BUTTON, send } from "../api.ts";

/** Creates a project with one document, and opens it. */
export function ShareButton() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  /** Kept when the second request fails, so trying again doesn't leave another empty project. */
  const project = useRef<string>(undefined);

  const create = async () => {
    setBusy(true);
    setError(undefined);
    try {
      if (project.current === undefined) {
        const response = await send("POST", "projects", { name: "Shared document" });
        if (!response.ok) return fail(response.status);
        project.current = ((await response.json()) as { id: string }).id;
      }
      const docId = uuidV4();
      const path = `projects/${project.current}/documents/${docId}`;
      const response = await send("PUT", path, { kind: "file" });
      if (!response.ok) return fail(response.status);
      router.push(`/scratch?doc=${docId}`);
    } catch {
      fail();
    }
  };
  const fail = (status?: number) => {
    setBusy(false);
    setError(
      status === 401
        ? "You've been signed out. Reload the page to sign in again."
        : status === 409
          ? "You already own as many projects as you can."
          : "That didn't work. Please try again in a while.",
    );
  };

  return (
    <>
      <button type="button" onClick={create} disabled={busy} className={BUTTON}>
        New shared document
      </button>
      {error !== undefined && <p role="alert">{error}</p>}
    </>
  );
}
