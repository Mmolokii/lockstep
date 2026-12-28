/**
 * An error's name and code, and those of its causes. Not its message: a failed
 * query's message lists its values, and those can be session tokens or names.
 */
function errorCodes(error: unknown): string[] {
  if (!(error instanceof Error)) return [];
  const code = (error as { code?: unknown }).code;
  const own = typeof code === "string" ? `${error.name} ${code}` : error.name;
  return [own, ...errorCodes(error.cause)];
}

export function logEvent(level: "warn" | "error", msg: string, ...details: unknown[]): void {
  console[level](JSON.stringify({ level, msg, errors: details.flatMap(errorCodes) }));
}

/**
 * Runs something that uses the database. If it fails, what's thrown says only
 * what was being done, because Next prints whatever a page throws, causes too.
 */
export async function withoutValues<T>(doing: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    logEvent("error", `${doing} failed`, error);
    throw new Error(`${doing} failed`);
  }
}
