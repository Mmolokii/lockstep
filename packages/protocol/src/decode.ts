import {
  Limits,
  type Message,
  MessageType,
  PROTOCOL_VERSION,
  Role,
  SyncSubtype,
  TRACE_ID_PATTERN,
} from "./messages.ts";

/**
 * Why a frame couldn't be decoded. `offset` is the byte position where
 * decoding stopped; it's safe to log, unlike the frame itself.
 *
 * Every kind closes the socket with 4400, except `unsupported-version`,
 * which closes with 4426 (RFC 0001, Versioning).
 */
export type DecodeError =
  | {
      kind:
        | "truncated"
        | "unknown-type"
        | "unknown-subtype"
        | "out-of-range"
        | "too-long"
        | "invalid-utf8"
        | "trailing-bytes";
      offset: number;
    }
  | { kind: "unsupported-version"; version: number; offset: number };

export type DecodeResult = { ok: true; message: Message } | { ok: false; error: DecodeError };

/** Thrown inside the reader only; `decode` turns it into a result. */
class Failure {
  readonly error: DecodeError;
  constructor(error: DecodeError) {
    this.error = error;
  }
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * A strict reader for lib0's encoding. lib0's own decoder (0.2.120) isn't used
 * here because:
 * - `readVarUint` returns 2^53 and above, unsafe integers, without an error
 *   when the overflow happens on the last byte.
 * - It accepts padded encodings such as `80 00` for 0, so one message could
 *   have many byte forms.
 * - It signals every other problem with a generic Error or TypeError, with no
 *   kind and no offset to map to a close code or log.
 */
class Reader {
  private pos = 0;
  private readonly bytes: Uint8Array;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  get offset(): number {
    return this.pos;
  }

  fail(kind: Exclude<DecodeError["kind"], "unsupported-version">, at = this.pos): never {
    throw new Failure({ kind, offset: at });
  }

  /** Unsigned LEB128, at most 2^53 − 1, in its shortest form. */
  varUint(max = Number.MAX_SAFE_INTEGER): number {
    const start = this.pos;
    let value = 0;
    let scale = 1;
    for (let i = 0; ; i++) {
      if (this.pos >= this.bytes.length) this.fail("truncated");
      // 8 groups of 7 bits hold 56 bits; anything longer can't be ≤ 2^53 − 1.
      if (i === 8) this.fail("out-of-range", start);
      const byte = this.bytes[this.pos++] as number;
      value += (byte & 0x7f) * scale;
      if (byte < 0x80) {
        // A zero final group after the first byte means a padded, non-canonical encoding.
        if (byte === 0 && i > 0) this.fail("out-of-range", start);
        if (value > max) this.fail("out-of-range", start);
        return value;
      }
      scale *= 128;
    }
  }

  /** `varUint(length)` then that many bytes, copied so the frame can be released. */
  bytesField(maxLength = Number.MAX_SAFE_INTEGER): Uint8Array {
    const start = this.pos;
    const length = this.varUint();
    if (length > maxLength) this.fail("too-long", start);
    if (length > this.bytes.length - this.pos) this.fail("truncated");
    const out = new Uint8Array(this.bytes.subarray(this.pos, this.pos + length));
    this.pos += length;
    return out;
  }

  string(maxLength: number): string {
    const start = this.pos;
    const raw = this.bytesField(maxLength);
    try {
      return utf8.decode(raw);
    } catch {
      return this.fail("invalid-utf8", start);
    }
  }

  end(): void {
    if (this.pos !== this.bytes.length) this.fail("trailing-bytes");
  }
}

function decodeSync(r: Reader): Message {
  const at = r.offset;
  const subtype = r.varUint();
  switch (subtype) {
    case SyncSubtype.Step1:
      return { type: "sync-step1", stateVector: r.bytesField() };
    case SyncSubtype.Step2:
      return { type: "sync-step2", update: r.bytesField() };
    case SyncSubtype.Update:
      return { type: "sync-update", update: r.bytesField() };
    default:
      return r.fail("unknown-subtype", at);
  }
}

function decodeAuth(r: Reader): Message {
  const at = r.offset;
  const protocolVersion = r.varUint();
  if (protocolVersion !== PROTOCOL_VERSION) {
    // The rest of the frame is another version's layout, so it isn't read.
    throw new Failure({ kind: "unsupported-version", version: protocolVersion, offset: at });
  }
  const tokenAt = r.offset;
  const token = r.string(Limits.tokenMaxBytes);
  if (token.length < Limits.tokenMinBytes) r.fail("out-of-range", tokenAt);
  const traceAt = r.offset;
  const traceId = r.string(Limits.traceIdMaxBytes);
  if (!TRACE_ID_PATTERN.test(traceId)) r.fail("out-of-range", traceAt);
  return { type: "auth", protocolVersion, token, traceId };
}

function decodeBody(r: Reader): Message {
  const at = r.offset;
  const type = r.varUint();
  switch (type) {
    case MessageType.Sync:
      return decodeSync(r);
    case MessageType.Awareness:
      return { type: "awareness", update: r.bytesField() };
    case MessageType.Auth:
      return decodeAuth(r);
    case MessageType.AuthOk: {
      const protocolVersion = r.varUint();
      const role = r.varUint(Role.Editor) as Role;
      return { type: "auth-ok", protocolVersion, role };
    }
    case MessageType.Ack:
      return { type: "ack", stateVector: r.bytesField() };
    case MessageType.Error: {
      const code = r.varUint();
      return { type: "error", code, detail: r.string(Limits.detailMaxBytes) };
    }
    case MessageType.Ping:
      return { type: "ping", nonce: r.varUint(Limits.nonceMax) };
    case MessageType.Pong:
      return { type: "pong", nonce: r.varUint(Limits.nonceMax) };
    case MessageType.DocMeta: {
      const docBytes = r.varUint();
      return { type: "doc-meta", docBytes, maxDocBytes: r.varUint() };
    }
    default:
      return r.fail("unknown-type", at);
  }
}

/**
 * Decodes one frame. Never throws: any input yields a message or a typed
 * error. Byte fields in the result are copies, not views into `frame`.
 */
export function decode(frame: Uint8Array): DecodeResult {
  const reader = new Reader(frame);
  try {
    const message = decodeBody(reader);
    reader.end();
    return { ok: true, message };
  } catch (e) {
    if (e instanceof Failure) return { ok: false, error: e.error };
    throw e;
  }
}
