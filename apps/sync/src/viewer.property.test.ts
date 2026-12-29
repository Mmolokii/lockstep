// #74: whatever a viewer sends, in whatever order, the document doesn't change.
import { CloseCode, encode, type Message, PROTOCOL_VERSION } from "@lockstep/protocol";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { Connection } from "./connection.ts";
import { EndedGrants } from "./ended-grants.ts";
import { silentLogger } from "./log.ts";
import { type RoomMember, RoomRegistry } from "./room.ts";
import { generateKeyPair, tokenFor } from "./testing/keys.ts";
import { createTokenVerifier } from "./tokens.ts";

const DOC = "0b4f4a8e-6f63-4d0c-9a2e-1f2d3c4b5a69";
const keys = generateKeyPair();
const verifier = createTokenVerifier(new Map([[keys.kid, keys.publicKey]]));
const EMPTY = new Uint8Array([0, 0]);

/** Text and deletions the document already has, so an attack can target both. */
function original(): Y.Doc {
  const doc = new Y.Doc();
  doc.clientID = 1;
  const text = doc.getText("content");
  text.insert(0, "the quick brown fox");
  text.delete(4, 6);
  return doc;
}
const ORIGINAL = Y.encodeStateAsUpdate(original());

/** A room holding the original, watched by another member, with one viewer connected. */
function room() {
  const rooms = new RoomRegistry(100_000);
  const relayed: string[] = [];
  const watcher: RoomMember = {
    deliver: (_frame, type) => relayed.push(type),
    evict: () => undefined,
  };
  const { doc } = rooms.get(DOC);
  Y.applyUpdate(doc, ORIGINAL);
  rooms.get(DOC).join(watcher);
  let closed: number | undefined;
  const connection = new Connection({
    docId: DOC,
    peer: {
      send: () => undefined,
      close: (code) => {
        closed ??= code;
      },
      bufferedAmount: () => 0,
    },
    rooms,
    verifier,
    log: silentLogger,
    authTimeoutMs: 5000,
    maxMessageBytes: 100_000,
    maxBufferedBytes: 100_000,
    loadTimeoutMs: 5000,
    maxSessionMs: 60_000,
    ended: new EndedGrants({ checkMs: 60_000, log: silentLogger }),
    ratePerSecond: 1000,
    rateBurst: 1000,
  });
  const receive = (message: Message) => connection.receive(encode(message), true);
  const token = tokenFor(keys, DOC, "viewer");
  receive({ type: "auth", protocolVersion: PROTOCOL_VERSION, token, traceId: "" });
  expect(connection.isOpen).toBe(true);
  const expectUnchanged = () => {
    // The whole state: deletions don't show in a state vector.
    expect(Buffer.from(Y.encodeStateAsUpdate(doc)).equals(ORIGINAL)).toBe(true);
    expect(relayed).toEqual([]);
  };
  const dispose = () => connection.dispose();
  return { connection, receive, closed: () => closed, expectUnchanged, dispose };
}

const edit = fc.oneof(
  fc.record({ kind: fc.constant("insert" as const), at: fc.nat(100), text: fc.string() }),
  fc.record({ kind: fc.constant("delete" as const), at: fc.nat(100), length: fc.nat(20) }),
  fc.record({ kind: fc.constant("format" as const), at: fc.nat(100), length: fc.nat(20) }),
  fc.record({ kind: fc.constant("other-type" as const), key: fc.string(), value: fc.string() }),
);

/** What a viewer's own copy would send after some edits: only the new part, or all of it. */
const editedUpdate = fc
  .record({
    startsFrom: fc.constantFrom("the document" as const, "nothing" as const),
    edits: fc.array(edit, { minLength: 1, maxLength: 6 }),
    whole: fc.boolean(),
  })
  .map(({ startsFrom, edits, whole }) => {
    const doc = new Y.Doc();
    doc.clientID = 2;
    if (startsFrom === "the document") Y.applyUpdate(doc, ORIGINAL);
    const before = Y.encodeStateVector(doc);
    const text = doc.getText("content");
    for (const e of edits) {
      if (e.kind === "other-type") {
        doc.getMap("other").set(e.key, e.value);
        continue;
      }
      const at = Math.min(e.at, text.length);
      if (e.kind === "insert") text.insert(at, e.text);
      else if (e.kind === "delete") text.delete(at, Math.min(e.length, text.length - at));
      else text.format(at, Math.min(e.length, text.length - at), { bold: true });
    }
    return whole ? Y.encodeStateAsUpdate(doc) : Y.encodeStateAsUpdate(doc, before);
  });

const isEmpty = (update: Uint8Array) => Buffer.from(update).equals(EMPTY);

/** Real updates with bytes changed or cut off, and plain noise. */
const brokenUpdate = fc.oneof(
  fc.uint8Array({ maxLength: 60 }),
  fc
    .tuple(editedUpdate, fc.array(fc.tuple(fc.nat(), fc.nat(255)), { maxLength: 4 }), fc.nat())
    .map(([update, changes, cut]) => {
      const bytes = Uint8Array.from(update);
      for (const [at, value] of changes) bytes[at % bytes.length] = value;
      return bytes.slice(0, bytes.length - (cut % 3));
    }),
);

describe("a viewer", () => {
  it("is closed with 4403 for any edit, in an update or a step 2", () => {
    fc.assert(
      fc.property(
        editedUpdate.filter((u) => !isEmpty(u)),
        fc.constantFrom("sync-update" as const, "sync-step2" as const),
        (update, type) => {
          const r = room();
          r.receive({ type, update });
          expect(r.closed()).toBe(CloseCode.Forbidden);
          r.expectUnchanged();
          r.dispose();
        },
      ),
      { numRuns: 300 },
    );
  });

  it("changes nothing with any run of messages, valid or broken, even after being closed", () => {
    const message: fc.Arbitrary<Message> = fc.oneof(
      fc.record({
        type: fc.constantFrom("sync-update" as const, "sync-step2" as const),
        update: fc.oneof(editedUpdate, brokenUpdate, fc.constant(EMPTY)),
      }),
      // The document's own state vector, or an empty one.
      fc.constantFrom(new Uint8Array([0]), Y.encodeStateVector(original())).map((stateVector) => ({
        type: "sync-step1" as const,
        stateVector,
      })),
      fc.record({ type: fc.constant("ping" as const), nonce: fc.nat() }),
      // Asking for more rights on a connection that's already open.
      fc.constant({
        type: "auth" as const,
        protocolVersion: PROTOCOL_VERSION,
        token: tokenFor(keys, DOC, "editor"),
        traceId: "",
      }),
    );
    fc.assert(
      fc.property(fc.array(message, { minLength: 1, maxLength: 8 }), (messages) => {
        const r = room();
        for (const m of messages) r.receive(m);
        r.expectUnchanged();
        r.dispose();
      }),
      { numRuns: 500 },
    );
  });
});
