/** Sends a change to one of our routes, which accept only JSON. */
export function send(
  method: "POST" | "PATCH" | "PUT" | "DELETE",
  path: string,
  body: object,
): Promise<Response> {
  return fetch(`/api/${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const PROBLEMS: Record<number, string> = {
  401: "You've been signed out. Reload the page to sign in again.",
  403: "Your role doesn't allow this any more.",
  404: "This project doesn't exist, or you no longer have access.",
  429: "That's a lot of changes at once. Please wait a while and try again.",
};

/** What to tell someone when a change was refused, or never answered. */
export function problem(status?: number, special: Record<number, string> = {}): string {
  if (status === undefined) return "The server can't be reached. Please try again.";
  return special[status] ?? PROBLEMS[status] ?? "That didn't work. Please try again.";
}

export const BUTTON =
  "rounded border border-neutral-300 px-3 py-1 hover:bg-neutral-100 disabled:opacity-50 dark:border-neutral-700 dark:hover:bg-neutral-800";

export const FIELD =
  "rounded border border-neutral-300 bg-white px-2 py-1 dark:border-neutral-700 dark:bg-neutral-950";
