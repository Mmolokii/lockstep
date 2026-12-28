// Apart from local-doc.ts so the home page can use it without loading Yjs.

const PREFIX = "lockstep:";

/** The IndexedDB database name for a document. */
export function storageName(name: string): string {
  if (name.trim() === "") throw new Error("a local document needs a name");
  return `${PREFIX}${name}`;
}
