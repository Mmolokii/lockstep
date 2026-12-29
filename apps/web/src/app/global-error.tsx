"use client";

import "./globals.css";
import { BUTTON } from "./api.ts";

/**
 * Shown instead of a page that failed, so it brings its own <html>. Next's own
 * uses inline styles, which the Content Security Policy blocks.
 */
export default function GlobalError() {
  return (
    <html lang="en">
      <body className="min-h-dvh bg-white text-neutral-900 antialiased dark:bg-neutral-950 dark:text-neutral-100">
        <title>Something went wrong · Lockstep</title>
        <main className="mx-auto flex max-w-3xl flex-col items-start gap-4 px-6 py-16">
          <h1 className="text-3xl font-semibold tracking-tight">Something went wrong</h1>
          <p role="alert">This page couldn't load.</p>
          <button type="button" className={BUTTON} onClick={() => location.reload()}>
            Try again
          </button>
        </main>
      </body>
    </html>
  );
}
