import * as Y from "yjs";

/**
 * Keeps one Y.Doc in step across tabs of the same origin with a
 * BroadcastChannel. No server is involved; this is local-first only.
 *
 * Messages (structured-cloned, never sent over the network):
 * - `{ t: "update", u }`: a local edit, as a Yjs update
 * - `{ t: "hello", sv }`: a tab joined; `sv` is its state vector
 * - `{ t: "sync", u, sv }`: reply to hello: what the newcomer is missing,
 *   plus the replier's state vector so the newcomer can send back what the
 *   replier is missing
 *
 * Anything else, or bytes Yjs can't apply, is ignored. Contents are never logged.
 *
 * Repair (#131, #132, ADR 0016): Yjs can leave an update that arrived before
 * one it depends on pending forever, even after the dependency arrives. A tab
 * whose document still has pending updates a moment after applying one from
 * the channel re-announces itself with `hello`, and the other tabs reply with
 * what it's missing. While updates stay pending it retries with a doubling
 * delay. Tabs in sync send nothing extra.
 */
export interface TabSyncOptions {
  /** How long pending updates may sit before this tab asks for a repair. */
  repairDelayMs?: number;
  /** Cap for the doubling retry delay while updates stay pending. */
  maxRepairDelayMs?: number;
}

export const REPAIR_DEFAULTS = { repairDelayMs: 500, maxRepairDelayMs: 30_000 } as const;

export interface TabSync {
  /** Announces this tab so open tabs send what it's missing. Call once local state has loaded. */
  announce(): void;
  close(): void;
}

type Message =
  | { readonly t: "update"; readonly u: Uint8Array }
  | { readonly t: "hello"; readonly sv: Uint8Array }
  | { readonly t: "sync"; readonly u: Uint8Array; readonly sv: Uint8Array };

const isBytes = (v: unknown): v is Uint8Array => v instanceof Uint8Array;

export function parseMessage(data: unknown): Message | null {
  if (typeof data !== "object" || data === null) return null;
  const m = data as Record<string, unknown>;
  if (m.t === "update" && isBytes(m.u)) return { t: "update", u: m.u };
  if (m.t === "hello" && isBytes(m.sv)) return { t: "hello", sv: m.sv };
  if (m.t === "sync" && isBytes(m.u) && isBytes(m.sv)) return { t: "sync", u: m.u, sv: m.sv };
  return null;
}

/** An update that changes nothing: no structs, empty delete set. */
const isEmptyUpdate = (u: Uint8Array) => u.length <= 2;

export function syncAcrossTabs(
  doc: Y.Doc,
  channelName: string,
  options: TabSyncOptions = {},
): TabSync {
  const channel = new BroadcastChannel(channelName);
  // Updates applied from the channel carry this origin, so they're never re-broadcast.
  const origin = channel;
  let closed = false;
  const baseDelay = options.repairDelayMs ?? REPAIR_DEFAULTS.repairDelayMs;
  const maxDelay = options.maxRepairDelayMs ?? REPAIR_DEFAULTS.maxRepairDelayMs;
  let repairDelay = baseDelay;
  let repairTimer: ReturnType<typeof setTimeout> | undefined;

  const hasPending = () => doc.store.pendingStructs !== null || doc.store.pendingDs !== null;
  const announce = () => post({ t: "hello", sv: Y.encodeStateVector(doc) });

  /** Arms one repair check if updates are pending and none is armed. */
  const scheduleRepair = () => {
    if (closed || repairTimer !== undefined || !hasPending()) return;
    repairTimer = setTimeout(() => {
      repairTimer = undefined;
      if (closed) return;
      if (!hasPending()) {
        // Pending updates usually resolve on their own when the missing one arrives.
        repairDelay = baseDelay;
        return;
      }
      announce();
      repairDelay = Math.min(repairDelay * 2, maxDelay);
      scheduleRepair();
    }, repairDelay);
  };

  const post = (message: Message) => {
    if (!closed) channel.postMessage(message);
  };

  const apply = (update: Uint8Array) => {
    try {
      Y.applyUpdate(doc, update, origin);
    } catch {
      // Malformed bytes from another tab: ignore rather than break this tab.
    }
    scheduleRepair();
  };

  const onUpdate = (update: Uint8Array, updateOrigin: unknown) => {
    if (updateOrigin !== origin) post({ t: "update", u: update });
  };

  channel.onmessage = (event: MessageEvent<unknown>) => {
    const message = parseMessage(event.data);
    if (message === null) return;
    switch (message.t) {
      case "update":
        apply(message.u);
        return;
      case "hello":
        post({
          t: "sync",
          u: Y.encodeStateAsUpdate(doc, message.sv),
          sv: Y.encodeStateVector(doc),
        });
        return;
      case "sync": {
        apply(message.u);
        const missing = Y.encodeStateAsUpdate(doc, message.sv);
        if (!isEmptyUpdate(missing)) post({ t: "update", u: missing });
        return;
      }
    }
  };

  doc.on("update", onUpdate);

  return {
    announce,
    close: () => {
      closed = true;
      clearTimeout(repairTimer);
      doc.off("update", onUpdate);
      channel.close();
    },
  };
}
