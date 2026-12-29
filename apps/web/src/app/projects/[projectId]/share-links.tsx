"use client";

import type { ShareLink } from "@lockstep/db/links";
import { useRouter } from "next/navigation";
import { type FormEvent, useRef, useState } from "react";
import { linkUrl } from "../../../lib/link-secret.ts";
import { BUTTON, problem, send } from "../../api.ts";
import { useReady } from "../../use-ready.ts";

interface Props {
  projectId: string;
  links: ShareLink[];
}

const FIELD =
  "rounded border border-neutral-300 bg-white px-2 py-1 dark:border-neutral-700 dark:bg-neutral-950";
/** The same on the server and in every browser, whatever their language. */
const day = (date: Date) => date.toISOString().slice(0, 10);
const people = (count: number) => `${count} ${count === 1 ? "person" : "people"}`;

export function ShareLinks({ projectId, links }: Props) {
  const router = useRouter();
  const ready = useReady();
  const [created, setCreated] = useState<{ id: string; url: string }>();
  const [asking, setAsking] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>();
  const [error, setError] = useState<string>();

  /** Sends one change, then shows the list as it is now. Undefined if it was refused. */
  const run = async <T,>(method: "POST" | "DELETE", path: string, body: object) => {
    setBusy(true);
    setError(undefined);
    setMessage(undefined);
    try {
      const response = await send(method, `projects/${projectId}/links${path}`, body);
      if (response.ok) {
        const answer = (await response.json()) as T;
        router.refresh();
        return answer;
      }
      setError(
        problem(response.status, {
          409: "This project has as many links as it can. Revoke one first.",
        }),
      );
    } catch {
      setError(problem());
    } finally {
      setBusy(false);
    }
    return undefined;
  };

  const create = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const days = Number(form.get("expires"));
    const link = await run<{ id: string; secret: string }>("POST", "", {
      role: form.get("role"),
      expiresInDays: days === 0 ? null : days,
    });
    if (link) setCreated({ id: link.id, url: linkUrl(location.origin, link.secret) });
  };

  const revoke = async (id: string) => {
    const answer = await run<{ removed: number }>("DELETE", `/${id}`, {});
    if (answer === undefined) return;
    setAsking(undefined);
    if (created?.id === id) setCreated(undefined);
    setMessage(
      answer.removed === 0
        ? "Link revoked."
        : `Link revoked, and ${people(answer.removed)} removed. A document they have open can stay open for up to an hour.`,
    );
  };

  return (
    <section aria-labelledby="links" className="flex flex-col gap-3">
      <h2 id="links" className="text-xl font-semibold">
        Share links
      </h2>
      <form onSubmit={create} className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1">
          People who join can
          <select name="role" defaultValue="viewer" className={FIELD}>
            <option value="viewer">view</option>
            <option value="editor">edit</option>
          </select>
        </label>
        <label className="flex flex-col gap-1">
          Link works for
          <select name="expires" defaultValue="7" className={FIELD}>
            <option value="1">1 day</option>
            <option value="7">7 days</option>
            <option value="30">30 days</option>
            <option value="0">as long as I keep it</option>
          </select>
        </label>
        <button type="submit" className={BUTTON} disabled={busy || !ready}>
          Create link
        </button>
      </form>
      {created && <NewLink url={created.url} />}
      {error !== undefined && <p role="alert">{error}</p>}
      {message !== undefined && <p role="status">{message}</p>}
      <ul className="flex flex-col gap-2">
        {links.map((link) => (
          <li key={link.id} className="flex flex-wrap items-center gap-3">
            <span>
              {link.role === "editor" ? "Can edit" : "Can view"}, created {day(link.createdAt)},{" "}
              {link.expired
                ? "expired"
                : link.expiresAt
                  ? `works until ${day(link.expiresAt)}`
                  : "doesn't expire"}
              , {people(link.members)} joined
            </span>
            {asking === link.id ? (
              <span role="alertdialog" aria-label="Revoke link" className="flex items-center gap-2">
                {link.members > 0 && `This also removes ${people(link.members)}.`}
                <button
                  type="button"
                  className={BUTTON}
                  disabled={busy}
                  onClick={() => revoke(link.id)}
                >
                  Revoke now
                </button>
                <button type="button" className={BUTTON} onClick={() => setAsking(undefined)}>
                  Keep it
                </button>
              </span>
            ) : (
              <button type="button" className={BUTTON} onClick={() => setAsking(link.id)}>
                Revoke
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function NewLink({ url }: { url: string }) {
  const input = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState<string>();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(url);
    } catch {
      // Not allowed: selected, so the person can copy it themselves.
      input.current?.select();
    }
  };
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor="new-link">Copy this link now. It won't be shown again.</label>
      <div className="flex gap-2">
        <input
          id="new-link"
          ref={input}
          readOnly
          value={url}
          onFocus={(event) => event.currentTarget.select()}
          className={`${FIELD} min-w-0 flex-1 font-mono text-sm`}
        />
        <button type="button" className={BUTTON} onClick={copy}>
          {copied === url ? "Copied" : "Copy"}
        </button>
      </div>
    </div>
  );
}
