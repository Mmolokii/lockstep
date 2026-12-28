import type { SavedDocument } from "@lockstep/db/store";
import * as Y from "yjs";

/** What's stored can't be turned back into the document. Opening it would let people build on damage. */
export class DamagedDocumentError extends Error {
  override readonly name = "DamagedDocumentError";
  /** The first update that is missing or can't be read. */
  readonly seq: number;
  readonly problem: "missing" | "unreadable";

  constructor(problem: "missing" | "unreadable", seq: number) {
    super(`update ${seq} is ${problem}`);
    this.problem = problem;
    this.seq = seq;
  }
}

/** There's no such document: it was never created, or it has been deleted. */
export class UnknownDocumentError extends Error {
  override readonly name = "UnknownDocumentError";
}

/** Rebuilds a document from its snapshot and the updates after it (RFC 0002, Load path). */
export function restore(saved: SavedDocument): Y.Doc {
  const { snapshot, updates, lastSeq } = saved;
  // Every update has the next number, so a gap means lost data.
  let next = (snapshot?.uptoSeq ?? 0) + 1;
  for (const { seq } of updates) {
    if (seq !== next) throw new DamagedDocumentError("missing", next);
    next += 1;
  }
  // Past last_seq is fine: another server has taken over and written since.
  if (next <= lastSeq) throw new DamagedDocumentError("missing", next);

  const doc = new Y.Doc();
  let reading = snapshot?.uptoSeq ?? 0;
  try {
    doc.transact(() => {
      if (snapshot !== undefined) Y.applyUpdate(doc, snapshot.state);
      for (const { seq, update } of updates) {
        reading = seq;
        Y.applyUpdate(doc, update);
      }
    });
  } catch {
    // Yjs's own message is dropped: it could quote the contents.
    throw new DamagedDocumentError("unreadable", reading);
  }
  return doc;
}
