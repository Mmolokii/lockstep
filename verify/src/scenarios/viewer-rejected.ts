import { encode, Role } from "@lockstep/protocol";
import { connectClient, type TestClient, tokenFor } from "@lockstep/sync/testing";
import * as Y from "yjs";
import {
  type Client,
  converged,
  letters,
  openClient,
  type ServerProcess,
  sameState,
  startServer,
  withTimeout,
} from "../harness.ts";
import type { Check } from "../report.ts";
import type { ScenarioContext } from "../scenarios.ts";

const FORBIDDEN = 4403;
const ROUNDS = 5;

type Random = () => number;
interface Attack {
  readonly kind: string;
  /** The frames to send back to back, given a copy of the document to edit. */
  readonly frames: (copy: Y.Doc, random: Random) => Uint8Array[];
}

const update = (u: Uint8Array) => encode({ type: "sync-update", update: u });
const step2 = (u: Uint8Array) => encode({ type: "sync-step2", update: u });
const EMPTY = new Uint8Array([0, 0]);

const attacks: readonly Attack[] = [
  { kind: "an update that inserts", frames: (copy, r) => [update(insertion(copy, r))] },
  { kind: "an update that only deletes", frames: (copy, r) => [update(deletion(copy, r))] },
  { kind: "a step 2 that inserts", frames: (copy, r) => [step2(insertion(copy, r))] },
  { kind: "a step 2 that only deletes", frames: (copy, r) => [step2(deletion(copy, r))] },
  {
    kind: "edits behind an allowed empty step 2, all in one burst",
    frames: (copy, r) => [
      step2(EMPTY),
      update(insertion(copy, r)),
      update(deletion(copy, r)),
      step2(Y.encodeStateAsUpdate(copy)),
    ],
  },
];

/** #103: whatever edits a viewer's socket sends, it's closed with 4403 and the document stays as it was. */
export async function viewerRejected(ctx: ScenarioContext): Promise<Check[]> {
  const { random } = ctx;
  const server = await startServer(ctx);
  const docId = await server.newDocument();
  const editor = openClient(ctx, server, docId, "editor");
  const reader = openClient(ctx, server, docId, "reader", "viewer");
  await Promise.all([editor.synced(), reader.synced()]);
  editor.text.insert(0, letters(random, 200));
  // Deletions too: a step 2 repeats them all, so an honest viewer could look like an attacker.
  editor.text.delete(50, 20);
  await editor.synced();
  await converged([editor, reader]);

  const before = Y.encodeStateAsUpdate(editor.doc);
  const frames = { editor: editor.frames.length, reader: reader.frames.length };
  const checks: Check[] = [];
  let [read, unchanged, attempts] = [0, 0, 0];
  for (const attack of attacks) {
    const codes: number[] = [];
    for (let i = 0; i < ROUNDS; i++) {
      attempts += 1;
      const viewer = await connect(ctx, server, docId, "viewer");
      const role = viewer.received.find((m) => m.type === "auth-ok")?.role;
      if (role === Role.Viewer && sameState(viewer.doc, editor.doc)) read += 1;
      for (const frame of attack.frames(copyOf(viewer.doc, random), random)) viewer.sendRaw(frame);
      codes.push((await withTimeout(viewer.closed, `${attack.kind} to be refused`)).code);
      // Someone who joins now gets the server's own copy: inserts, state vector and deletions.
      const fresh = await connect(ctx, server, docId, "viewer");
      if (Buffer.from(Y.encodeStateAsUpdate(fresh.doc)).equals(before)) unchanged += 1;
      fresh.close();
    }
    const right = codes.filter((c) => c === FORBIDDEN).length;
    checks.push({
      name: `${attack.kind}: the socket is closed with ${FORBIDDEN}`,
      ok: right === ROUNDS,
      detail: `${right}/${ROUNDS}${right === ROUNDS ? "" : `, got ${[...new Set(codes)]}`}`,
    });
  }
  const relayed = [editor, reader]
    .flatMap((c) =>
      c.frames
        .slice(frames[c.name as keyof typeof frames])
        .filter((f) => f.direction === "received"),
    )
    .filter((f) => f.message.type === "sync-update").length;

  // The honest viewer reconnects holding a document with deletions in it, then reads on.
  reader.sync.simulateOffline(true);
  await reader.until((s) => s.status === "offline", "to be offline");
  reader.sync.simulateOffline(false);
  await reader.synced();
  editor.text.insert(0, letters(random, 10));
  await editor.synced();
  await converged([editor, reader]);
  const connections = reader.frames.at(-1)?.connection;

  // The same attacks with an editor's token: every one must change the document.
  let landed = 0;
  for (const attack of attacks) {
    const attacker = await connect(ctx, server, docId, "editor");
    const old = Y.encodeStateAsUpdate(editor.doc);
    for (const frame of attack.frames(copyOf(attacker.doc, random), random)) {
      attacker.sendRaw(frame);
    }
    await changed(editor, old, attack.kind);
    landed += 1;
    attacker.close();
  }

  return [
    ...checks,
    {
      name: "Every viewer connected with a viewer's token and could read the document",
      ok: read === attempts,
      detail: `${read}/${attempts}`,
    },
    {
      name: "After every attempt the document was the same, state vector and deletions included",
      ok: unchanged === attempts,
      detail: `${unchanged}/${attempts}`,
    },
    {
      name: "Nothing from a viewer reached the others in the room",
      ok: relayed === 0,
      detail: `${relayed} updates relayed`,
    },
    {
      name: "An honest viewer stayed connected, reconnected once and kept reading",
      ok: connections === 2 && reader.sync.state.role === "viewer",
      detail: `${connections} connections`,
    },
    {
      name: "The same frames from an editor do change the document",
      ok: landed === attacks.length,
      detail: `${landed}/${attacks.length}`,
    },
  ];
}

/** A raw socket with a real token, once its handshake is done. */
async function connect(
  ctx: ScenarioContext,
  server: ServerProcess,
  docId: string,
  role: "editor" | "viewer",
): Promise<TestClient> {
  const client = ctx.teardown.add(
    `raw ${role}`,
    connectClient({ port: server.port, docId, token: tokenFor(server.keys, docId, role) }),
    (c) => c.close(),
  );
  await withTimeout(client.handshake, `the raw ${role} to connect`);
  return client;
}

/** A copy to edit, so the attacker sends only the frames the attack made. */
function copyOf(doc: Y.Doc, random: Random): Y.Doc {
  const copy = new Y.Doc();
  copy.clientID = Math.floor(random() * 2 ** 32);
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  return copy;
}

/** The update one edit makes, as Yjs would send it. */
function captured(doc: Y.Doc, edit: (text: Y.Text) => void): Uint8Array {
  let made: Uint8Array | undefined;
  doc.once("update", (u: Uint8Array) => {
    made = u;
  });
  edit(doc.getText("content"));
  if (made === undefined) throw new Error("the attack's edit changed nothing");
  return made;
}

const insertion = (doc: Y.Doc, random: Random) =>
  captured(doc, (t) => t.insert(Math.floor(random() * t.length), letters(random, 8)));

function deletion(doc: Y.Doc, random: Random): Uint8Array {
  const made = captured(doc, (t) => t.delete(Math.floor(random() * (t.length - 5)), 5));
  if (Y.decodeUpdate(made).structs.length > 0) throw new Error("a deletion carried an insert");
  return made;
}

/** Resolves once the client's document differs from `old`. */
function changed(client: Client, old: Uint8Array, what: string): Promise<void> {
  let check = () => {};
  return withTimeout(
    new Promise<void>((resolve) => {
      check = () => {
        if (!Buffer.from(Y.encodeStateAsUpdate(client.doc)).equals(old)) resolve();
      };
      client.doc.on("update", check);
      check();
    }),
    `${what} from an editor to change the document`,
  ).finally(() => client.doc.off("update", check));
}
