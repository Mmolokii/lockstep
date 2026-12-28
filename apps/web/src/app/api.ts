/** Sends a change to one of our routes, which accept only JSON. */
export function send(
  method: "POST" | "PATCH" | "PUT",
  path: string,
  body: object,
): Promise<Response> {
  return fetch(`/api/${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

export const BUTTON =
  "rounded border border-neutral-300 px-3 py-1 hover:bg-neutral-100 disabled:opacity-50 dark:border-neutral-700 dark:hover:bg-neutral-800";
