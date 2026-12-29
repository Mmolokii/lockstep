"use client";

import { useState } from "react";
import { forgetLinkSecret } from "../lib/link-secret.ts";
import { countUnsaved, deleteRoomCopies } from "../lib/local-copies.ts";
import { BUTTON, send } from "./api.ts";

interface SignInProps {
  failed: boolean;
  /** The page to come back to. */
  returnTo?: "/" | "/join";
}

export function SignIn({ failed, returnTo = "/" }: SignInProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(failed);

  const signIn = async () => {
    setBusy(true);
    setError(false);
    try {
      const response = await send("POST", "auth/sign-in/social", {
        provider: "github",
        callbackURL: returnTo,
        errorCallbackURL: `${returnTo}?signin=failed`,
      });
      if (!response.ok) throw new Error(`sign-in answered ${response.status}`);
      const { url } = (await response.json()) as { url: string };
      location.assign(url);
    } catch {
      setError(true);
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col items-start gap-2">
      <button type="button" className={BUTTON} onClick={signIn} disabled={busy}>
        Sign in with GitHub
      </button>
      {error && <p role="alert">Signing in didn't work. Please try again.</p>}
    </div>
  );
}

type Step = "idle" | "confirm" | "busy" | "failed" | "copies-left";

export function SignOut() {
  const [step, setStep] = useState<Step>("idle");
  const [unsaved, setUnsaved] = useState(0);

  const signOut = async () => {
    setStep("busy");
    try {
      if (!(await send("POST", "auth/sign-out", {})).ok) throw new Error("sign-out was refused");
    } catch {
      // Still signed in, so nothing is deleted.
      setStep("failed");
      return;
    }
    forgetLinkSecret();
    if (await deleteRoomCopies()) location.replace("/");
    else setStep("copies-left");
  };

  const ask = () => {
    const count = countUnsaved();
    setUnsaved(count);
    if (count === 0) void signOut();
    else setStep("confirm");
  };

  if (step === "copies-left") {
    return (
      <p role="alert">
        You're signed out, but some documents are still stored in this browser. Close its other
        Lockstep tabs, and clear this site's data if the computer is shared.
      </p>
    );
  }
  return (
    <div className="flex flex-col items-start gap-2">
      {step === "confirm" ? (
        <div role="alertdialog" aria-label="Unsaved edits" className="flex flex-col gap-2">
          <p>
            {unsaved === 1 ? "1 document has" : `${unsaved} documents have`} edits that may not be
            saved yet. Signing out deletes them from this browser.
          </p>
          <div className="flex gap-2">
            <button type="button" className={BUTTON} onClick={signOut}>
              Sign out anyway
            </button>
            <button type="button" className={BUTTON} onClick={() => setStep("idle")}>
              Stay signed in
            </button>
          </div>
        </div>
      ) : (
        <button type="button" className={BUTTON} onClick={ask} disabled={step === "busy"}>
          Sign out
        </button>
      )}
      {step === "failed" && <p role="alert">Signing out didn't work. Please try again.</p>}
    </div>
  );
}
