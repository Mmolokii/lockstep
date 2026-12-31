import type { Config } from "./config.ts";
import type { Check } from "./report.ts";
import { malformedMessage } from "./scenarios/malformed-message.ts";
import { offlineMerge } from "./scenarios/offline-merge.ts";
import { smoke } from "./scenarios/smoke.ts";
import { syncTwoClients } from "./scenarios/sync-two-clients.ts";
import { viewerRejected } from "./scenarios/viewer-rejected.ts";
import type { Teardown } from "./teardown.ts";

/**
 * What the runner hands an active scenario. The runner owns preconditions,
 * teardown and seeding (see runner.ts), so a scenario can't skip them.
 */
export interface ScenarioContext {
  readonly config: Config;
  /** Register every process, socket and temp dir the moment it exists; the runner releases all of them, pass or fail. */
  readonly teardown: Teardown;
  /** Printed on every run. Replay a failure with `pnpm verify <scenario> --seed <n>`. */
  readonly seed: number;
  /** The only source of randomness a scenario may use. Never call Math.random. */
  readonly random: () => number;
}

/**
 * An end-to-end behaviour the system must have, driven against real processes.
 *
 * A scenario is either:
 * - `active`: it has a `run` function, and CI requires it to pass, or
 * - `pending`: the components it drives don't exist yet. It names the issue
 *   that will make it active. `verify check-registry` fails if that issue is
 *   closed while the scenario is still pending, so "done" can't happen without
 *   the scenario passing.
 *
 * Rules for writing `run` (also in AGENTS.md):
 * - Start your own sync server on port 0 (OS-assigned) and register it with
 *   `teardown`. Never depend on a server that happens to be running.
 * - Connect with Node's built-in `WebSocket` client and the real encoders from
 *   `@lockstep/protocol`. Never hand-write frames, except malformed ones on purpose.
 * - Authenticate with real signed room tokens from a per-run test key pair.
 *   Never use placeholder strings like `room:user:role`.
 * - Every step asserts something observable. A step that can't fail isn't a check.
 * - Wait on events (a message, a close code) with a timeout, never on a fixed sleep alone.
 */
export interface Scenario {
  readonly name: string;
  readonly summary: string;
  /** What the scenario asserts, in order. Printed on every run, including pending ones. */
  readonly asserts: readonly string[];
  /** Workspace paths the scenario drives. */
  readonly requires: readonly string[];
  /** Issue that implements this scenario. */
  readonly issue: number;
  readonly status: "active" | "pending";
  readonly run?: (ctx: ScenarioContext) => Promise<Check[]>;
}

export const scenarios: readonly Scenario[] = [
  {
    name: "sync-two-clients",
    summary: "Two scripted clients edit the same line concurrently and converge",
    asserts: [
      "A real sync server process starts on a free port and reports ready",
      "Clients A and B connect to the same room and complete the two-step sync",
      "A and B insert different text at the same position of the same line, and each sends its edit before the other's arrives",
      "Both clients end with byte-identical document state",
      "Each client receives an `ack` whose state vector covers its own updates",
    ],
    requires: ["apps/sync", "packages/sync-client", "packages/protocol"],
    issue: 100,
    status: "active",
    run: syncTwoClients,
  },
  {
    name: "offline-merge",
    summary: "A client edits while offline, reconnects, and merges without conflict",
    asserts: [
      "Clients A and B are synced in one room",
      "A goes offline (socket closed, client keeps editing)",
      "A and B both edit while A is offline",
      "A reconnects; the handshake exchanges only the missing updates",
      "Both clients converge, no edit is lost, and A's status returns to `synced`",
    ],
    requires: ["apps/sync", "packages/sync-client", "packages/protocol"],
    issue: 101,
    status: "active",
    run: offlineMerge,
  },
  {
    name: "viewer-rejected",
    summary: "A viewer's raw edit closes the socket with 4403 and changes nothing",
    asserts: [
      "A viewer connects with a valid viewer room token, and can read the document",
      "The viewer sends a raw sync `update` message: the server closes the socket with code 4403",
      "A viewer sending a non-empty sync step 2 is also closed with 4403",
      "The room's state vector and its deletions are unchanged after every attempt",
      "The same edits from an editor do change the document, so the attacks were real",
      "An honest viewer keeps reading throughout, and can reconnect",
    ],
    requires: ["apps/sync", "packages/sync-client", "packages/protocol"],
    issue: 103,
    status: "active",
    run: viewerRejected,
  },
  {
    name: "malformed-message",
    summary: "Fuzzed and truncated frames never crash the server",
    asserts: [
      "A healthy client is connected and synced",
      "A second socket sends random, truncated and oversized frames",
      "Each offending socket is closed with 4400 (or 4413 for oversized frames)",
      "The server process stays up and /healthz keeps answering",
      "The healthy client can still edit and receive acks throughout",
    ],
    requires: ["apps/sync", "packages/protocol"],
    issue: 102,
    status: "active",
    run: malformedMessage,
  },
  {
    name: "smoke",
    summary: "A deployed environment answers end to end (deploy gate)",
    asserts: [
      "The home page returns 200 with the expected app shell",
      "The sync server's /healthz and /readyz return 200",
      "Web gives a room token to the deploy workflow, proved by GitHub, and to nobody else",
      "With that token, an edit to the test document is saved, and the next client gets it",
      "Both apps report the commit being deployed",
    ],
    requires: ["apps/sync", "apps/web"],
    issue: 52,
    status: "active",
    run: smoke,
  },
];

export function findScenario(name: string): Scenario | undefined {
  return scenarios.find((s) => s.name === name);
}
