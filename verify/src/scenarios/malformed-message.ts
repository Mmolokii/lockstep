import { randomUUID } from "node:crypto";
import { decode, encode, PROTOCOL_VERSION } from "@lockstep/protocol";
import { connectClient, type TestClient, tokenFor } from "@lockstep/sync/testing";
import * as Y from "yjs";
import {
  type Client,
  letters,
  openClient,
  type ServerProcess,
  startServer,
  withTimeout,
} from "../harness.ts";
import type { Check } from "../report.ts";
import type { ScenarioContext } from "../scenarios.ts";

const MALFORMED = 4400;
const TOO_LARGE = 4413;
/** SYNC_MAX_MESSAGE_BYTES's default (RFC 0001). */
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

type Random = () => number;
interface Attack {
  readonly kind: string;
  readonly times: number;
  readonly expect: number;
  readonly frame: (random: Random) => Uint8Array | string;
  /** Sent as the very first frame, instead of after a normal handshake. */
  readonly beforeAuth?: boolean;
}

const attacks: readonly Attack[] = [
  { kind: "random bytes", times: 15, expect: MALFORMED, frame: randomFrame },
  {
    kind: "random bytes before auth",
    times: 10,
    expect: MALFORMED,
    frame: randomFrame,
    beforeAuth: true,
  },
  { kind: "truncated messages", times: 20, expect: MALFORMED, frame: truncatedFrame },
  { kind: "a broken update in a valid frame", times: 15, expect: MALFORMED, frame: brokenUpdate },
  { kind: "text frames", times: 3, expect: MALFORMED, frame: textPing },
  {
    kind: "oversized frames",
    times: 2,
    expect: TOO_LARGE,
    frame: () => new Uint8Array(MAX_MESSAGE_BYTES + 1),
  },
];
const FLIPPED = 60;

/** #102: whatever one socket sends, the server closes that socket and keeps serving the others. */
export async function malformedMessage(ctx: ScenarioContext): Promise<Check[]> {
  const { random } = ctx;
  const server = await startServer(ctx);
  const docId = randomUUID();
  const healthy = openClient(ctx, server, docId, "healthy");
  const peer = openClient(ctx, server, docId, "peer");
  await Promise.all([healthy.synced(), peer.synced()]);

  const checks: Check[] = [];
  let typed = "";
  let [served, answered, sockets] = [0, 0, 0];
  /** After every bad frame: /healthz answers, and an edit still reaches the peer and is acknowledged. */
  const stillServing = async () => {
    sockets += 1;
    const res = await fetch(`http://127.0.0.1:${server.port}/healthz`);
    if (res.status === 200 && server.running()) answered += 1;
    const text = letters(random, 4);
    healthy.text.insert(typed.length, text);
    typed += text;
    await arrived(peer, typed);
    await healthy.synced();
    served += 1;
  };

  for (const attack of attacks) {
    const codes: number[] = [];
    for (let i = 0; i < attack.times; i++) {
      const bad = await attacker(ctx, server, docId, attack.beforeAuth === true);
      bad.sendRaw(attack.frame(random));
      codes.push((await withTimeout(bad.closed, `${attack.kind} to be refused`)).code);
      await stillServing();
    }
    const right = codes.filter((c) => c === attack.expect).length;
    checks.push({
      name: `${attack.kind}: the socket is closed with ${attack.expect}`,
      ok: right === attack.times,
      detail: `${right}/${attack.times}${right === attack.times ? "" : `, got ${[...new Set(codes)]}`}`,
    });
  }

  // Bit flips can leave an update that still decodes, which an editor is allowed
  // to send. So either outcome is fine, in a room of its own; crashing isn't.
  const flips = { refused: 0, accepted: 0 };
  for (let i = 0; i < FLIPPED; i++) {
    const bad = await attacker(ctx, server, randomUUID(), false);
    bad.sendRaw(flippedUpdate(random));
    bad.send({ type: "ping", nonce: 1 });
    const outcome = await Promise.race([
      bad.closed.then(({ code }) => code),
      bad.waitFor((m) => m.type === "pong").then(() => "answered" as const),
    ]);
    if (outcome === MALFORMED) flips.refused += 1;
    else if (outcome === "answered") flips.accepted += 1;
    bad.close();
    await stillServing();
  }
  const { state } = healthy.sync;
  const neverClosed = [healthy, peer].every((c) => c.frames.every((f) => f.connection === 1));
  return [
    ...checks,
    {
      name: "updates with flipped bits: closed with 4400, or handled as a normal update",
      ok: flips.refused + flips.accepted === FLIPPED,
      detail: `${flips.refused} refused, ${flips.accepted} accepted`,
    },
    {
      name: "The same server process answered /healthz after every one",
      ok: answered === sockets && server.running(),
      detail: `${answered}/${sockets}`,
    },
    {
      name: "The healthy client's edits were acknowledged and relayed after every one",
      ok: served === sockets && state.status === "synced",
      detail: `${served}/${sockets}`,
    },
    {
      name: "The healthy sockets never dropped, and nothing leaked into their document",
      ok: neverClosed && healthy.text.toString() === typed && peer.text.toString() === typed,
      detail: `${typed.length} characters`,
    },
  ];
}

/** A socket about to misbehave: authenticated and synced, unless it attacks before auth. */
async function attacker(
  ctx: ScenarioContext,
  server: ServerProcess,
  docId: string,
  manual: boolean,
): Promise<TestClient> {
  const client = ctx.teardown.add(
    "attacking socket",
    connectClient({ port: server.port, docId, token: tokenFor(server.keys, docId), manual }),
    (c) => c.close(),
  );
  await withTimeout(manual ? client.opened : client.handshake, "the attacking socket to connect");
  return client;
}

/** Resolves once the client's text equals `text`. */
function arrived(client: Client, text: string): Promise<void> {
  let check = () => {};
  return withTimeout(
    new Promise<void>((resolve) => {
      check = () => {
        if (client.text.toString() === text) resolve();
      };
      client.doc.on("update", check);
      check();
    }),
    `the edit to reach ${client.name}`,
  ).finally(() => client.doc.off("update", check));
}

const int = (random: Random, below: number) => Math.floor(random() * below);

/** Calls `make` until the frame is one the protocol refuses as malformed. */
function untilMalformed(make: () => Uint8Array): Uint8Array {
  for (;;) {
    const frame = make();
    const result = decode(frame);
    if (!result.ok && result.error.kind !== "unsupported-version") return frame;
  }
}

function randomFrame(random: Random): Uint8Array {
  return untilMalformed(() =>
    Uint8Array.from({ length: 1 + int(random, 200) }, () => int(random, 256)),
  );
}

/** An update that inserts and deletes text, from an author made for it. */
function someUpdate(random: Random): Uint8Array {
  const doc = new Y.Doc();
  doc.clientID = int(random, 2 ** 32);
  const text = doc.getText("content");
  text.insert(0, letters(random, 5 + int(random, 40)));
  text.delete(int(random, 4), 1);
  text.insert(int(random, 4), letters(random, 5));
  return Y.encodeStateAsUpdate(doc);
}

function truncatedFrame(random: Random): Uint8Array {
  const update = someUpdate(random);
  const messages = [
    encode({ type: "sync-update", update }),
    encode({ type: "sync-step2", update }),
    encode({ type: "sync-step1", stateVector: Y.encodeStateVectorFromUpdate(update) }),
    encode({
      type: "auth",
      protocolVersion: PROTOCOL_VERSION,
      token: letters(random, 60),
      traceId: "",
    }),
  ];
  return untilMalformed(() => {
    const whole = messages[int(random, messages.length)] as Uint8Array;
    return whole.slice(0, int(random, whole.length));
  });
}

/** Would be a valid ping if it were sent as binary, so only the text check can refuse it. */
function textPing(random: Random): string {
  return new TextDecoder().decode(encode({ type: "ping", nonce: int(random, 128) }));
}

/** Passes the frame decoder; only parsing the update inside it can catch this. */
function brokenUpdate(random: Random): Uint8Array {
  for (;;) {
    const whole = someUpdate(random);
    const update = whole.slice(0, 1 + int(random, whole.length - 1));
    try {
      Y.decodeUpdate(update);
    } catch {
      return encode({ type: "sync-update", update });
    }
  }
}

function flippedUpdate(random: Random): Uint8Array {
  const update = someUpdate(random);
  for (let i = 0; i < 1 + int(random, 3); i++) {
    const at = int(random, update.length);
    update[at] = (update[at] as number) ^ (1 << int(random, 8));
  }
  return encode({ type: "sync-update", update });
}
