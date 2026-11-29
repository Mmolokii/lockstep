import * as encoding from "lib0/encoding";

/**
 * The payload of an `awareness` message, in y-protocols/awareness encoding:
 *
 *   varUint(count) { varUint(clientID) varUint(clock) varString(stateJSON) } × count
 *
 * A state of `null` means the client has gone (RFC 0001, Awareness). The
 * server parses these to enforce one client ID per connection and to remove
 * a client's presence when its socket closes.
 */
export interface AwarenessEntry {
  clientID: number;
  clock: number;
  /** The JSON text, unparsed. `"null"` removes the client. */
  state: string;
}

export type AwarenessParseResult =
  | { ok: true; entries: AwarenessEntry[] }
  | { ok: false; reason: "truncated" | "out-of-range" | "invalid-utf8" | "trailing-bytes" };

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

class Stop {
  readonly reason: Extract<AwarenessParseResult, { ok: false }>["reason"];
  constructor(reason: Stop["reason"]) {
    this.reason = reason;
  }
}

/** Shortest-form LEB128 up to 2^53 − 1, as in the frame decoder. */
function readVarUint(bytes: Uint8Array, at: { pos: number }): number {
  let value = 0;
  let scale = 1;
  for (let i = 0; ; i++) {
    if (at.pos >= bytes.length) throw new Stop("truncated");
    if (i === 8) throw new Stop("out-of-range");
    const byte = bytes[at.pos++] as number;
    value += (byte & 0x7f) * scale;
    if (byte < 0x80) {
      if ((byte === 0 && i > 0) || value > Number.MAX_SAFE_INTEGER) throw new Stop("out-of-range");
      return value;
    }
    scale *= 128;
  }
}

/** Parses an awareness payload. Never throws. JSON validity is the caller's check. */
export function parseAwarenessUpdate(bytes: Uint8Array): AwarenessParseResult {
  const at = { pos: 0 };
  try {
    const count = readVarUint(bytes, at);
    // Each entry needs at least 3 bytes, so a larger count can't be honest.
    if (count > (bytes.length - at.pos) / 3) throw new Stop("truncated");
    const entries: AwarenessEntry[] = [];
    for (let i = 0; i < count; i++) {
      const clientID = readVarUint(bytes, at);
      const clock = readVarUint(bytes, at);
      const length = readVarUint(bytes, at);
      if (length > bytes.length - at.pos) throw new Stop("truncated");
      let state: string;
      try {
        state = utf8.decode(bytes.subarray(at.pos, at.pos + length));
      } catch {
        throw new Stop("invalid-utf8");
      }
      at.pos += length;
      entries.push({ clientID, clock, state });
    }
    if (at.pos !== bytes.length) throw new Stop("trailing-bytes");
    return { ok: true, entries };
  } catch (e) {
    if (e instanceof Stop) return { ok: false, reason: e.reason };
    throw e;
  }
}

/** Encodes entries in y-protocols/awareness encoding. */
export function encodeAwarenessUpdate(entries: readonly AwarenessEntry[]): Uint8Array {
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, entries.length);
  for (const entry of entries) {
    for (const [name, value] of [
      ["clientID", entry.clientID],
      ["clock", entry.clock],
    ] as const) {
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new RangeError(`cannot encode awareness: ${name} out of range`);
      }
    }
    encoding.writeVarUint(e, entry.clientID);
    encoding.writeVarUint(e, entry.clock);
    encoding.writeVarString(e, entry.state);
  }
  return encoding.toUint8Array(e);
}
