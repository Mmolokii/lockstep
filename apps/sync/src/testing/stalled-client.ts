import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { connect, type Socket } from "node:net";
import { encode, PROTOCOL_VERSION } from "@lockstep/protocol";

/**
 * A WebSocket client written on raw TCP, so a test controls reading. It
 * upgrades, authenticates with a masked client frame (RFC 6455 §5.3), and then
 * never reads again: it doesn't take frames (a slow consumer, #36) and doesn't
 * answer pings (a half-open connection, #37). Node's WebSocket can do neither.
 */
export async function connectStalledClient(
  port: number,
  docId: string,
  token: string,
): Promise<Socket> {
  const socket = connect(port, "127.0.0.1");
  await once(socket, "connect");
  socket.write(
    [
      `GET /rooms/${docId} HTTP/1.1`,
      `Host: 127.0.0.1:${port}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`,
      "Sec-WebSocket-Version: 13",
      "",
      "",
    ].join("\r\n"),
  );
  let head = "";
  while (!head.includes("\r\n\r\n")) {
    head += ((await once(socket, "data")) as [Buffer])[0].toString("latin1");
  }
  if (!head.startsWith("HTTP/1.1 101")) {
    socket.destroy();
    throw new Error(`upgrade refused: ${head.split("\r\n", 1)[0]}`);
  }
  const payload = encode({ type: "auth", protocolVersion: PROTOCOL_VERSION, token, traceId: "" });
  const mask = randomBytes(4);
  const length =
    payload.length < 126
      ? [payload.length | 0x80]
      : [126 | 0x80, payload.length >> 8, payload.length & 0xff];
  const masked = payload.map((b, i) => b ^ (mask[i % 4] as number));
  socket.write(Buffer.concat([Buffer.from([0x82, ...length]), mask, Buffer.from(masked)]));
  socket.pause(); // from here on, nothing is read
  return socket;
}
