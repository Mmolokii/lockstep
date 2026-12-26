import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { test } from "node:test";
import { keyLines, withKeys } from "./dev-keys.mjs";

function parse(lines) {
  const env = {};
  for (const line of lines) {
    const i = line.indexOf("=");
    let value = line.slice(i + 1);
    if (value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1);
    env[line.slice(0, i)] = value;
  }
  return env;
}

test("keyLines makes a pair whose private key signs what the public key verifies", () => {
  const env = parse(keyLines(new Date("2026-12-04T10:00:00Z")));
  assert.equal(env.ROOM_TOKEN_KID, "dev-2026-12-04");
  const privateKey = createPrivateKey({
    key: Buffer.from(env.ROOM_TOKEN_PRIVATE_KEY, "base64"),
    format: "der",
    type: "pkcs8",
  });
  const publicKey = createPublicKey(JSON.parse(env.ROOM_TOKEN_PUBLIC_KEYS)[env.ROOM_TOKEN_KID]);
  const data = Buffer.from("payload");
  assert.ok(verify(null, data, publicKey, sign(null, data, privateKey)));
  assert.ok(!env.ROOM_TOKEN_PRIVATE_KEY.includes("\n"));
});

test("withKeys appends to .env, refuses to overwrite, and replaces with force", () => {
  const first = withKeys("DATABASE_URL=x\n", ["ROOM_TOKEN_KID=a"], false);
  assert.equal(
    first,
    "DATABASE_URL=x\n\n# Room-token keys from pnpm keys:dev (local only)\nROOM_TOKEN_KID=a\n",
  );
  assert.throws(() => withKeys(first, ["ROOM_TOKEN_KID=b"], false), /--force/);
  const replaced = withKeys(first, ["ROOM_TOKEN_KID=b"], true);
  assert.match(replaced, /^DATABASE_URL=x\n/);
  assert.match(replaced, /ROOM_TOKEN_KID=b\n$/);
  assert.doesNotMatch(replaced, /ROOM_TOKEN_KID=a/);
  assert.equal(withKeys("", ["ROOM_TOKEN_KID=c"], false).startsWith("# Room-token"), true);
});
