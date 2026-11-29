import * as encoding from "lib0/encoding";
import {
  Limits,
  type Message,
  MessageType,
  PROTOCOL_VERSION,
  Role,
  SyncSubtype,
  TRACE_ID_PATTERN,
} from "./messages.ts";

const utf8 = new TextEncoder();

function check(condition: boolean, what: string): void {
  if (!condition) throw new RangeError(`cannot encode: ${what}`);
}

function uint(value: number, max: number, what: string): number {
  check(Number.isSafeInteger(value) && value >= 0 && value <= max, `${what} out of range`);
  return value;
}

function boundedString(value: string, maxBytes: number, what: string): Uint8Array {
  const bytes = utf8.encode(value);
  check(bytes.length <= maxBytes, `${what} longer than ${maxBytes} bytes`);
  return bytes;
}

/**
 * Encodes one message as one frame. Encoding is the trusted path, so an
 * invalid field is a programmer error and throws a RangeError; it never
 * produces a frame that `decode` would reject.
 */
export function encode(message: Message): Uint8Array {
  const e = encoding.createEncoder();
  const max = Number.MAX_SAFE_INTEGER;
  switch (message.type) {
    case "sync-step1":
      encoding.writeVarUint(e, MessageType.Sync);
      encoding.writeVarUint(e, SyncSubtype.Step1);
      encoding.writeVarUint8Array(e, message.stateVector);
      break;
    case "sync-step2":
      encoding.writeVarUint(e, MessageType.Sync);
      encoding.writeVarUint(e, SyncSubtype.Step2);
      encoding.writeVarUint8Array(e, message.update);
      break;
    case "sync-update":
      encoding.writeVarUint(e, MessageType.Sync);
      encoding.writeVarUint(e, SyncSubtype.Update);
      encoding.writeVarUint8Array(e, message.update);
      break;
    case "awareness":
      encoding.writeVarUint(e, MessageType.Awareness);
      encoding.writeVarUint8Array(e, message.update);
      break;
    case "auth": {
      check(message.protocolVersion === PROTOCOL_VERSION, "this encoder speaks protocol v1 only");
      const token = boundedString(message.token, Limits.tokenMaxBytes, "token");
      check(token.length >= Limits.tokenMinBytes, "empty token");
      const traceId = boundedString(message.traceId, Limits.traceIdMaxBytes, "traceId");
      check(TRACE_ID_PATTERN.test(message.traceId), "traceId must match [A-Za-z0-9-]");
      encoding.writeVarUint(e, MessageType.Auth);
      encoding.writeVarUint(e, message.protocolVersion);
      encoding.writeVarUint8Array(e, token);
      encoding.writeVarUint8Array(e, traceId);
      break;
    }
    case "auth-ok":
      encoding.writeVarUint(e, MessageType.AuthOk);
      encoding.writeVarUint(e, uint(message.protocolVersion, max, "protocolVersion"));
      encoding.writeVarUint(e, uint(message.role, Role.Editor, "role"));
      break;
    case "ack":
      encoding.writeVarUint(e, MessageType.Ack);
      encoding.writeVarUint8Array(e, message.stateVector);
      break;
    case "error": {
      const code = uint(message.code, max, "error code");
      const detail = boundedString(message.detail, Limits.detailMaxBytes, "detail");
      encoding.writeVarUint(e, MessageType.Error);
      encoding.writeVarUint(e, code);
      encoding.writeVarUint8Array(e, detail);
      break;
    }
    case "ping":
      encoding.writeVarUint(e, MessageType.Ping);
      encoding.writeVarUint(e, uint(message.nonce, Limits.nonceMax, "nonce"));
      break;
    case "pong":
      encoding.writeVarUint(e, MessageType.Pong);
      encoding.writeVarUint(e, uint(message.nonce, Limits.nonceMax, "nonce"));
      break;
    case "doc-meta":
      encoding.writeVarUint(e, MessageType.DocMeta);
      encoding.writeVarUint(e, uint(message.docBytes, max, "docBytes"));
      encoding.writeVarUint(e, uint(message.maxDocBytes, max, "maxDocBytes"));
      break;
  }
  return encoding.toUint8Array(e);
}
