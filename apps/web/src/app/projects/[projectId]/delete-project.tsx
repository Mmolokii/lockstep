"use client";

import { useState } from "react";
import { BUTTON } from "../../api.ts";
import { useChange } from "../../use-change.ts";

interface Props {
  projectId: string;
  /** How many files, and how many people other than the one looking, lose it. */
  documents: number;
  others: number;
}

const some = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** For owners only. */
export function DeleteProject({ projectId, documents, others }: Props) {
  const { busy, error, run } = useChange(projectId);
  const [asking, setAsking] = useState(false);
  const what = documents === 0 ? "the project" : some(documents, "document", "documents");
  const who = others === 0 ? "" : `, for you and ${some(others, "other person", "other people")}`;

  return (
    <section aria-labelledby="delete" className="flex flex-col items-start gap-3">
      <h2 id="delete" className="text-xl font-semibold">
        Delete project
      </h2>
      {error !== undefined && <p role="alert">{error}</p>}
      {asking ? (
        <div
          role="alertdialog"
          aria-labelledby="delete"
          aria-describedby="delete-what"
          className="flex flex-wrap items-center gap-2"
        >
          <span id="delete-what">
            This deletes {what}
            {who}. It can't be undone.
          </span>
          <button
            type="button"
            className={BUTTON}
            disabled={busy}
            onClick={() => run("DELETE", "", {}, {}, "/")}
          >
            Delete for good
          </button>
          <button type="button" className={BUTTON} onClick={() => setAsking(false)}>
            Cancel
          </button>
        </div>
      ) : (
        <button type="button" className={BUTTON} onClick={() => setAsking(true)}>
          Delete this project
        </button>
      )}
    </section>
  );
}
