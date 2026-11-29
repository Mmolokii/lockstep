/**
 * Wire protocol v1: message types, field limits and the decoded message shape.
 * Specified by RFC 0001 (docs/rfcs/0001-wire-protocol-v1.md); the reference
 * is docs/protocol.md. Every number here is part of the wire contract and
 * must never be renumbered or reused.
 */

export const PROTOCOL_VERSION = 1;

/** The first varUint of every frame. */
export const MessageType = {
  Sync: 0,
  Awareness: 1,
  Auth: 2,
  AuthOk: 3,
  Ack: 4,
  Error: 5,
  Ping: 6,
  Pong: 7,
  DocMeta: 8,
} as const;
export type MessageType = (typeof MessageType)[keyof typeof MessageType];

/** The second varUint of a `sync` message; matches y-protocols/sync. */
export const SyncSubtype = {
  Step1: 0,
  Step2: 1,
  Update: 2,
} as const;
export type SyncSubtype = (typeof SyncSubtype)[keyof typeof SyncSubtype];

export const Role = {
  Viewer: 0,
  Editor: 1,
} as const;
export type Role = (typeof Role)[keyof typeof Role];

/** Codes carried by the non-fatal `error` message. Clients ignore unknown codes. */
export const ErrorCode = {
  AwarenessRejected: 1,
} as const;
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export const Limits = {
  tokenMinBytes: 1,
  tokenMaxBytes: 4096,
  traceIdMaxBytes: 64,
  detailMaxBytes: 256,
  nonceMax: 0xffff_ffff,
} as const;

/** `[A-Za-z0-9-]`, possibly empty. */
export const TRACE_ID_PATTERN = /^[A-Za-z0-9-]*$/;

export type Message =
  | { type: "sync-step1"; stateVector: Uint8Array }
  | { type: "sync-step2"; update: Uint8Array }
  | { type: "sync-update"; update: Uint8Array }
  | { type: "awareness"; update: Uint8Array }
  | { type: "auth"; protocolVersion: number; token: string; traceId: string }
  | { type: "auth-ok"; protocolVersion: number; role: Role }
  | { type: "ack"; stateVector: Uint8Array }
  | { type: "error"; code: number; detail: string }
  | { type: "ping"; nonce: number }
  | { type: "pong"; nonce: number }
  | { type: "doc-meta"; docBytes: number; maxDocBytes: number };

export type MessageName = Message["type"];

/** Who may send each message. The server closes 4400 on a server-only message from a client. */
export function sender(type: MessageName): "client" | "server" | "both" {
  switch (type) {
    case "auth":
    case "ping":
      return "client";
    case "auth-ok":
    case "ack":
    case "error":
    case "pong":
    case "doc-meta":
      return "server";
    default:
      return "both";
  }
}
