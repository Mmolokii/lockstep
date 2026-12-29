/**
 * The nonce this page was loaded with, for styles added by script. Read from a
 * script Next marked rather than passed down as a prop: a refresh renders with
 * a new nonce, but the browser keeps to the first.
 */
export const pageNonce = (): string | undefined =>
  document.querySelector<HTMLScriptElement>("script[nonce]")?.nonce || undefined;
