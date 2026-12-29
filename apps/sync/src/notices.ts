import type { IncomingMessage, ServerResponse } from "node:http";
import type { EndedGrants } from "./ended-grants.ts";
import type { Logger } from "./log.ts";
import type { TokenVerifier } from "./tokens.ts";

/** Where `web` says that access has ended (RFC 0003). On the public port, so everything is checked. */
export const NOTICE_PATH = "/internal/ended-grants";
export const MAX_NOTICE_BYTES = 64 * 1024;

export async function receiveNotice(
  req: IncomingMessage,
  res: ServerResponse,
  { verifier, ended, log }: { verifier: TokenVerifier; ended: EndedGrants; log: Logger },
): Promise<void> {
  if (req.method !== "POST") {
    res.writeHead(405, { allow: "POST" }).end();
    return;
  }
  const body = await readBody(req);
  if (body === undefined) {
    res.writeHead(413, { connection: "close" }).end();
    return;
  }
  const verified = verifier.verifyNotice(body);
  if (!verified.ok) {
    // The caller learns nothing about why. A wrong key here means every notice is being lost.
    log.warn("notice.refused", { reason: verified.reason });
    res.writeHead(401).end();
    return;
  }
  ended.end(verified.notice.grants, verified.notice.reason, "notice");
  res.writeHead(204).end();
}

/** The body, or undefined as soon as it's over the limit. */
function readBody(req: IncomingMessage): Promise<string | undefined> {
  if (Number(req.headers["content-length"] ?? 0) > MAX_NOTICE_BYTES) {
    return Promise.resolve(undefined);
  }
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_NOTICE_BYTES) {
        chunks.push(chunk);
        return;
      }
      // Not `for await`: leaving that early destroys the socket before the answer is sent.
      req.pause();
      resolve(undefined);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    // The caller went away. Nothing can be answered.
    req.on("error", () => resolve(undefined));
  });
}
