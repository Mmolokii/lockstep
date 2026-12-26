#!/usr/bin/env node
// Generates a local Ed25519 key pair for room tokens and writes it to .env
// (#46). `web` signs with the private key; `sync` verifies with the public one.
//
//   pnpm keys:dev            add keys to .env (refuses if it already has some)
//   pnpm keys:dev --force    replace them
//
// .env is gitignored, and the private key never leaves this machine. Never
// use these keys anywhere but local development.

import { generateKeyPairSync } from "node:crypto";
import { closeSync, constants, ftruncateSync, openSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";

const KEYS = ["ROOM_TOKEN_KID", "ROOM_TOKEN_PRIVATE_KEY", "ROOM_TOKEN_PUBLIC_KEYS"];

/** The .env lines for a fresh key pair. */
export function keyLines(now = new Date()) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const kid = `dev-${now.toISOString().slice(0, 10)}`;
  const der = privateKey.export({ type: "pkcs8", format: "der" }).toString("base64");
  const pem = publicKey.export({ type: "spki", format: "pem" });
  return [
    `ROOM_TOKEN_KID=${kid}`,
    // PKCS#8 DER, base64: one line, so any .env parser reads it.
    `ROOM_TOKEN_PRIVATE_KEY=${der}`,
    // Single quotes keep the JSON's \n escapes for JSON.parse to read.
    `ROOM_TOKEN_PUBLIC_KEYS='${JSON.stringify({ [kid]: pem })}'`,
  ];
}

/** Returns .env's text with the key lines added, or replaced when `force` is set. */
export function withKeys(existing, lines, force) {
  const has = existing.split("\n").some((l) => KEYS.some((k) => l.startsWith(`${k}=`)));
  if (has && !force) {
    throw new Error(".env already has room-token keys; pass --force to replace them");
  }
  const kept = existing
    .split("\n")
    .filter((l) => !KEYS.some((k) => l.startsWith(`${k}=`)))
    .join("\n")
    .replace(/\n*$/, "");
  return `${kept === "" ? "" : `${kept}\n\n`}# Room-token keys from pnpm keys:dev (local only)\n${lines.join("\n")}\n`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const path = join(import.meta.dirname, "..", ".env");
  // One open file for the read and the write, so nothing can swap the file
  // between them. Created 0600 when missing: it holds a private key.
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT, 0o600);
  try {
    const text = withKeys(readFileSync(fd, "utf8"), keyLines(), process.argv.includes("--force"));
    ftruncateSync(fd, 0);
    writeSync(fd, text, 0);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  } finally {
    closeSync(fd);
  }
  if (process.exitCode === 1) process.exit(1);
  console.log("Wrote room-token keys to .env");
}
