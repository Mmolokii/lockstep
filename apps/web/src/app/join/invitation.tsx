"use client";

import type { Invitation as Offer } from "@lockstep/db/links";
import { useCallback, useEffect, useState } from "react";
import { forgetLinkSecret, takeLinkSecret } from "../../lib/link-secret.ts";
import { SignIn } from "../account.tsx";
import { BUTTON, problem, send } from "../api.ts";

interface Props {
  signedInAs: string | undefined;
  signInFailed: boolean;
}

type State =
  | { step: "reading" | "no-link" | "sign-in" | "broken" }
  | { step: "failed"; message: string }
  | { step: "offer" | "joining"; secret: string; offer: Offer };

const MAY = {
  editor: "You'll be an editor: you can read and change its files.",
  viewer: "You'll be a viewer: you can read its files, but not change them.",
};

export function Invitation({ signedInAs, signInFailed }: Props) {
  const [state, setState] = useState<State>({ step: "reading" });
  const signedIn = signedInAs !== undefined;

  /** A link that doesn't work never will, so it's forgotten. Anything else can be tried again. */
  const refused = useCallback((status?: number) => {
    if (status === 404) forgetLinkSecret();
    setState(status === 404 ? { step: "broken" } : { step: "failed", message: problem(status) });
  }, []);

  const read = useCallback(async () => {
    const secret = takeLinkSecret();
    if (secret === undefined) return setState({ step: "no-link" });
    if (!signedIn) return setState({ step: "sign-in" });
    setState({ step: "reading" });
    try {
      const response = await send("POST", "join/preview", { secret });
      if (!response.ok) return refused(response.status);
      setState({ step: "offer", secret, offer: (await response.json()) as Offer });
    } catch {
      refused();
    }
  }, [signedIn, refused]);

  useEffect(() => {
    void read();
    // Opening another link in this tab changes only the part after the #.
    const onHash = () => location.hash !== "" && void read();
    addEventListener("hashchange", onHash);
    return () => removeEventListener("hashchange", onHash);
  }, [read]);

  const join = async (secret: string, offer: Offer) => {
    setState({ step: "joining", secret, offer });
    try {
      const response = await send("POST", "join", { secret });
      if (!response.ok) return refused(response.status);
      const { projectId } = (await response.json()) as { projectId: string };
      forgetLinkSecret();
      location.assign(`/projects/${projectId}`);
    } catch {
      refused();
    }
  };

  switch (state.step) {
    case "reading":
      return <p role="status">Reading the link…</p>;
    case "no-link":
      return <p role="alert">This link is incomplete. Ask for it again, or copy all of it.</p>;
    case "broken":
      return (
        <p role="alert">
          This link doesn't work. It may have expired or been revoked, or you may have been removed
          from the project.
        </p>
      );
    case "sign-in":
      return (
        <>
          <p>You've been invited to a project. Sign in to see which one.</p>
          <SignIn failed={signInFailed} returnTo="/join" />
        </>
      );
    case "failed":
      return (
        <>
          <p role="alert">{state.message}</p>
          <button type="button" className={BUTTON} onClick={read}>
            Try again
          </button>
        </>
      );
    default: {
      const { offer, secret, step } = state;
      const { effect, name, role } = offer;
      return (
        <>
          <h2 className="text-xl font-semibold break-words">{name}</h2>
          <p>{effect === "none" ? "You're already in this project." : MAY[role]}</p>
          <p className="text-neutral-600 dark:text-neutral-400">Signed in as {signedInAs}.</p>
          <button
            type="button"
            className={BUTTON}
            disabled={step === "joining"}
            onClick={() => join(secret, offer)}
          >
            {effect === "none"
              ? "Open project"
              : effect === "raise"
                ? "Become an editor"
                : "Join project"}
          </button>
        </>
      );
    }
  }
}
