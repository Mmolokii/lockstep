import { randomUUID } from "node:crypto";
import * as Y from "yjs";
import { type Client, converged, lastAck, letters, openClient, startServer } from "../harness.ts";
import type { Check } from "../report.ts";
import type { ScenarioContext } from "../scenarios.ts";

const ROUNDS = 25;
const LINE = "const total = ;";
const AT = LINE.indexOf(";");

/** #100: concurrent inserts at one position of one line converge, and are acknowledged. */
export async function syncTwoClients(ctx: ScenarioContext): Promise<Check[]> {
  const server = await startServer(ctx);
  const docId = randomUUID();
  const a = openClient(ctx, server, docId, "A");
  const b = openClient(ctx, server, docId, "B");
  await Promise.all([a.synced(), b.synced()]);
  a.text.insert(0, `${LINE}\n`);
  await converged([a, b]);

  let concurrent = 0;
  let intact = 0;
  let acked = 0;
  for (let round = 0; round < ROUNDS; round++) {
    const [fromA, fromB] = [letters(ctx.random, 6), letters(ctx.random, 6)];
    const marks = [a.frames.length, b.frames.length] as const;
    a.text.insert(AT, fromA);
    b.text.insert(AT, fromB);
    if (ctx.random() < 0.3) a.text.delete(AT, 1);

    await converged([a, b]);
    await Promise.all([a.synced(), b.synced()]);
    if (sentFirst(a, marks[0]) && sentFirst(b, marks[1])) concurrent += 1;
    const [line = "", rest] = a.text.toString().split("\n");
    if (line.startsWith("const total = ") && line.endsWith(";") && rest === "") intact += 1;
    if (
      [a, b].every(
        (c) => (lastAck(c).get(c.doc.clientID) ?? 0) >= Y.getState(c.doc.store, c.doc.clientID),
      )
    )
      acked += 1;
  }

  // Someone who wasn't there gets the same document from the server.
  const late = openClient(ctx, server, docId, "C");
  await late.synced();
  await converged([a, b, late]);

  const of = (n: number) => `${n}/${ROUNDS} rounds`;
  return [
    {
      name: "Real server process, both clients synced",
      ok: server.running(),
      detail: `port ${server.port}`,
    },
    {
      name: "A and B each sent their edit before the other's arrived",
      ok: concurrent === ROUNDS,
      detail: of(concurrent),
    },
    {
      name: "Both end with byte-identical state, and the line around the edits is intact",
      ok: intact === ROUNDS,
      detail: `${of(intact)}, ${a.text.length} characters`,
    },
    {
      name: "Each client got an ack covering its own updates",
      ok: acked === ROUNDS,
      detail: of(acked),
    },
    {
      name: "A client that joins afterwards gets the same state",
      ok: late.text.toString() === a.text.toString(),
      detail: `${late.text.length} characters`,
    },
  ];
}

/** Whether the client's first edit since `mark` left before anyone else's reached it. */
function sentFirst(client: Client, mark: number): boolean {
  const first = client.frames.slice(mark).find((f) => f.message.type === "sync-update");
  return first?.direction === "sent";
}
