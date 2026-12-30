import { useRouter } from "next/navigation";
import { useState } from "react";
import { problem, send } from "./api.ts";

/** Changes to one project, one at a time, with what to tell the person about the last one. */
export function useChange(projectId: string) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>();
  const [error, setError] = useState<string>();

  /**
   * Sends one change, then shows the page as it is now, or goes to `next`: never
   * both, because a refresh can win over leaving the page. Undefined if it was refused.
   * An empty `path` is the project itself.
   */
  const run = async <T>(
    method: "POST" | "PATCH" | "DELETE",
    path: string,
    body: object = {},
    special: Record<number, string> = {},
    next?: string,
  ): Promise<T | undefined> => {
    setBusy(true);
    setError(undefined);
    setMessage(undefined);
    try {
      const response = await send(method, `projects/${projectId}${path && `/${path}`}`, body);
      if (response.ok) {
        const answer = (await response.json()) as T;
        if (next === undefined) router.refresh();
        else location.assign(next);
        return answer;
      }
      setError(problem(response.status, special));
    } catch {
      setError(problem());
    } finally {
      setBusy(false);
    }
    return undefined;
  };

  return { busy, message, setMessage, error, run };
}

/** What a change says about documents people have open. Empty once those are closed. */
export const closing = (closed: boolean) =>
  closed ? "" : " Documents they have open close within a minute.";
