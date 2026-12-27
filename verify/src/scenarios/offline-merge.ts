import { randomUUID } from "node:crypto";
import type { Message } from "@lockstep/protocol";
import * as Y from "yjs";
import { type Client, converged, lastAck, letters, openClient, startServer } from "../harness.ts";
import type { Check } from "../report.ts";
import type { ScenarioContext } from "../scenarios.ts";

const ROUNDS = 8;
const EDITS = 6;

/** #101: edits made on both sides of a disconnect all survive the merge. */
export async function offlineMerge(ctx: ScenarioContext): Promise<Check[]> {
  const { random } = ctx;
  const server = await startServer(ctx);
  const docId = randomUUID();
  const a = openClient(ctx, server, docId, "A");
  const b = openClient(ctx, server, docId, "B");
  await Promise.all([a.synced(), b.synced()]);
  a.text.insert(0, Array.from({ length: 60 }, (_, i) => `line ${i}\n`).join(""));
  await converged([a, b]);
  await a.synced();

  const count = { apart: 0, pending: 0, kept: 0, minimal: 0, synced: 0 };
  let [inserted, deleted] = [0, 0];
  for (let round = 0; round < ROUNDS; round++) {
    const base = lines(a);
    a.sync.simulateOffline(true);
    await a.until((s) => s.status === "offline", "to be offline");

    // Whole lines only, so what must survive is known exactly: every line
    // either side added, and every shared line neither side deleted.
    const expected = new Set(base);
    for (const client of [a, b]) {
      for (let i = 0; i < EDITS; i++) {
        const line = `${client.name} ${round}.${i} ${letters(random, 8)}`;
        insertLine(client, Math.floor(random() * lines(client).length), line);
        expected.add(line);
        inserted += 1;
      }
      const gone = base[Math.floor(random() * base.length)] as string;
      deleteLine(client, gone);
      expected.delete(gone);
      deleted += 1;
    }
    await b.synced();
    if (!lines(a).some((l) => l.startsWith(`B ${round}.`))) count.apart += 1;
    if (a.sync.state.pending === EDITS + 1) count.pending += 1;

    const mark = a.frames.length;
    a.sync.simulateOffline(false);
    await converged([a, b]);
    await a.synced();

    const merged = lines(a);
    if (merged.length === expected.size && merged.every((l) => expected.has(l))) count.kept += 1;
    if (exchangedOnlyMissing(a, mark)) count.minimal += 1;
    const covered =
      (lastAck(a).get(a.doc.clientID) ?? 0) >= Y.getState(a.doc.store, a.doc.clientID);
    if (covered && a.sync.state.pending === 0) count.synced += 1;
  }

  const each = (name: string, n: number, more = ""): Check => ({
    name,
    ok: n === ROUNDS,
    detail: `${n}/${ROUNDS} rounds${more}`,
  });
  return [
    each("While A was offline, B's edits reached the server but not A", count.apart),
    each("A counted every offline edit as pending", count.pending),
    each(
      "After reconnecting, both have the same state with no edit lost or duplicated",
      count.kept,
      `, ${inserted} lines added, ${deleted} deleted`,
    ),
    each("The handshake carried only what each side was missing", count.minimal),
    each("A returned to synced, with an ack covering its offline edits", count.synced),
  ];
}

const lines = (c: Client): string[] => c.text.toString().split("\n").slice(0, -1);

const offsetOf = (all: readonly string[], index: number): number =>
  all.slice(0, index).reduce((sum, l) => sum + l.length + 1, 0);

function insertLine(client: Client, index: number, line: string): void {
  client.text.insert(offsetOf(lines(client), index), `${line}\n`);
}

function deleteLine(client: Client, line: string): void {
  const all = lines(client);
  client.text.delete(offsetOf(all, all.indexOf(line)), line.length + 1);
}

/**
 * Whether neither step 2 since `mark` repeats operations the other side's
 * step 1 said it had. Both must carry something: each side edited.
 */
function exchangedOnlyMissing(client: Client, mark: number): boolean {
  const frame = (direction: "sent" | "received", type: Message["type"]) =>
    client.frames.slice(mark).find((f) => f.direction === direction && f.message.type === type)
      ?.message;
  return (["sent", "received"] as const).every((direction) => {
    const step2 = frame(direction, "sync-step2");
    const step1 = frame(direction === "sent" ? "received" : "sent", "sync-step1");
    if (step2?.type !== "sync-step2" || step1?.type !== "sync-step1") return false;
    const known = Y.decodeStateVector(step1.stateVector);
    const { structs } = Y.decodeUpdate(step2.update);
    return structs.length > 0 && structs.every((s) => s.id.clock >= (known.get(s.id.client) ?? 0));
  });
}
