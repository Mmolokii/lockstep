"use client";

import { type FormEvent, useId, useState } from "react";
import { BUTTON, send } from "./api.ts";

interface Props {
  /** Renames this project. Without it, creates one and opens it. */
  project?: { id: string; name: string };
}

const MESSAGES: Record<number, string> = {
  400: "That name can't be used.",
  401: "You've been signed out. Reload the page to sign in again.",
  403: "Your role doesn't allow this any more.",
  404: "This project doesn't exist, or you no longer have access.",
  409: "You already own as many projects as you can.",
  429: "That's a lot of changes at once. Please wait a while and try again.",
};

export function ProjectNameForm({ project }: Props) {
  const input = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const name = new FormData(event.currentTarget).get("name");
    setBusy(true);
    setError(undefined);
    try {
      const response = project
        ? await send("PATCH", `projects/${project.id}`, { name })
        : await send("POST", "projects", { name });
      if (response.ok) {
        const id = project?.id ?? ((await response.json()) as { id: string }).id;
        location.assign(`/projects/${id}`);
        return;
      }
      setError(MESSAGES[response.status] ?? "That didn't work. Please try again.");
    } catch {
      setError("The server can't be reached. Please try again.");
    }
    setBusy(false);
  };

  return (
    <form onSubmit={submit} className="flex flex-col items-start gap-2">
      <label htmlFor={input}>{project ? "Project name" : "New project"}</label>
      <div className="flex gap-2">
        <input
          id={input}
          name="name"
          required
          maxLength={100}
          defaultValue={project?.name}
          autoComplete="off"
          className="rounded border border-neutral-300 bg-transparent px-3 py-1 dark:border-neutral-700"
        />
        <button type="submit" className={BUTTON} disabled={busy}>
          {project ? "Rename" : "Create"}
        </button>
      </div>
      {error !== undefined && <p role="alert">{error}</p>}
    </form>
  );
}
