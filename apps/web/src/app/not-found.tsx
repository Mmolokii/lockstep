import type { Metadata } from "next";

export const metadata: Metadata = { title: "Not found · Lockstep" };

/** Next's own uses inline styles, which the Content Security Policy blocks. */
export default function NotFound() {
  return (
    <main className="mx-auto flex max-w-3xl flex-col items-start gap-4 px-6 py-16">
      <h1 className="text-3xl font-semibold tracking-tight">Page not found</h1>
      <p className="text-neutral-600 dark:text-neutral-400">
        It doesn't exist, or you don't have access to it.
      </p>
      <a href="/" className="underline">
        All projects
      </a>
    </main>
  );
}
