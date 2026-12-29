import type { EndReason, RecentlyEnded } from "@lockstep/db/store";
import { CloseCode } from "@lockstep/protocol";
import type { Logger } from "./log.ts";

/** How a socket closes when its access has ended (RFC 0003). The client acts on the code. */
export const CLOSE_FOR: Readonly<Record<EndReason, readonly [code: number, reason: string]>> = {
  removed: [CloseCode.Forbidden, "access removed"],
  // The client fetches a new token and carries on in the new role.
  changed: [CloseCode.InvalidToken, "access changed"],
  deleted: [CloseCode.RoomNotFound, "project deleted"],
};

/**
 * How the server learned of ended access. A `check` finding any means a notice
 * was lost; `startup` is what ended before this server ran.
 */
export const END_SOURCES = ["notice", "check", "startup"] as const;
export type EndSource = (typeof END_SOURCES)[number];

/** Every token naming a grant expires 5.5 minutes after it ends at the latest, clock difference included. */
const REMEMBER_MS = 10 * 60_000;
/** After a failed check, sooner than the next one would be. */
const RETRY_MS = 5_000;

export interface EndedGrantsOptions {
  /** Reads what ended lately. Without it, there are only notices. */
  read?: ((since?: Date) => Promise<RecentlyEnded>) | undefined;
  /** How often to read it while anyone is connected. */
  checkMs: number;
  log: Logger;
  onEnded?: (source: EndSource, count: number) => void;
}

/**
 * Access that has ended lately, and the sockets to close when more does.
 *
 * `web` sends a signed notice at once. In case that's lost, the server also
 * reads the `ended_grants` table every `checkMs` while anyone is connected
 * (ADR 0019), and once at startup, for tokens that are still valid.
 */
export class EndedGrants {
  private readonly options: EndedGrantsOptions;
  /** Oldest first. */
  private readonly known = new Map<string, { reason: EndReason; at: number }>();
  private readonly watchers = new Map<string, Set<(reason: EndReason) => void>>();
  /** The last read's time, in the database's clock. Undefined: read the last 10 minutes. */
  private asOf: Date | undefined;
  private reading: Promise<void> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private failing = false;
  private stopped = false;
  /** Everything that ended before this moment is known, or nobody was connected then. */
  private coveredUntil = performance.now();
  private becomeReady: () => void = () => undefined;
  /**
   * Resolves once the first read has worked; undefined from then on. Until
   * then, a token could name access that ended before this server started.
   */
  ready: Promise<void> | undefined;

  constructor(options: EndedGrantsOptions) {
    this.options = options;
    if (options.read === undefined) return;
    this.ready = new Promise((resolve) => {
      this.becomeReady = resolve;
    });
    void this.check();
  }

  /** Why this access ended, if it did. */
  reasonFor(grantId: string): EndReason | undefined {
    return this.known.get(grantId)?.reason;
  }

  /** Calls `onEnd` if this access ends. Ask `reasonFor` first. Returns how to stop watching. */
  watch(grantId: string, onEnd: (reason: EndReason) => void): () => void {
    const watching = this.watchers.get(grantId) ?? new Set();
    this.watchers.set(grantId, watching.add(onEnd));
    // Nobody was connected for a while, so nothing was read.
    if (this.options.read && this.asOf === undefined) void this.check();
    return () => {
      watching.delete(onEnd);
      if (watching.size === 0 && this.watchers.get(grantId) === watching) {
        this.watchers.delete(grantId);
      }
    };
  }

  /** Remembers that these ended, and closes their sockets. Repeating it does nothing. */
  end(grantIds: readonly string[], reason: EndReason, source: EndSource): void {
    this.forgetOld();
    let count = 0;
    for (const grantId of grantIds) {
      if (this.known.has(grantId)) continue;
      this.known.set(grantId, { reason, at: performance.now() });
      count += 1;
      // A copy: closing a socket stops its watching.
      for (const onEnd of [...(this.watchers.get(grantId) ?? [])]) onEnd(reason);
    }
    if (count === 0) return;
    this.options.onEnded?.(source, count);
    this.options.log.info("grants.ended", { source, reason, count });
  }

  /** How long ago the last check worked, in ms; 0 with nothing to check, or nobody to check for. */
  checkAgeMs(): number {
    if (this.options.read === undefined) return 0;
    return this.ready === undefined && this.watchers.size === 0
      ? 0
      : performance.now() - this.coveredUntil;
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  /** Reads what has ended since the last time. Calls during a read share it. */
  private check(): Promise<void> {
    this.reading ??= this.readOnce().finally(() => {
      this.reading = undefined;
      this.schedule();
    });
    return this.reading;
  }

  private async readOnce(): Promise<void> {
    const { read, log } = this.options;
    if (read === undefined || this.stopped) return;
    const startedAt = performance.now();
    try {
      const { asOf, grants } = await read(this.asOf);
      if (this.stopped) return;
      const source = this.ready === undefined ? "check" : "startup";
      for (const { grantId, reason } of grants) this.end([grantId], reason, source);
      this.asOf = asOf;
      this.coveredUntil = startedAt;
      this.ready = undefined;
      this.becomeReady();
      if (this.failing) log.info("grants.check_recovered");
      this.failing = false;
    } catch (error) {
      const { code, name } = error as { code?: string; name?: string };
      // Once per outage, not once per try.
      if (!this.failing) log.warn("grants.check_failed", { error: code ?? name });
      this.failing = true;
    }
  }

  private schedule(): void {
    if (this.options.read === undefined || this.stopped) return;
    clearTimeout(this.timer);
    const { checkMs } = this.options;
    this.timer = setTimeout(
      () => this.tick(),
      this.failing ? Math.min(checkMs, RETRY_MS) : checkMs,
    );
    this.timer.unref();
  }

  private tick(): void {
    this.forgetOld();
    if (this.ready === undefined && this.watchers.size === 0) {
      // Nobody is connected, so the database can sleep. Whoever comes next has
      // a token under 6 minutes old, and `watch` reads the last 10.
      this.asOf = undefined;
      this.coveredUntil = performance.now();
      this.schedule();
      return;
    }
    void this.check();
  }

  private forgetOld(): void {
    const before = performance.now() - REMEMBER_MS;
    for (const [grantId, { at }] of this.known) {
      if (at > before) return;
      this.known.delete(grantId);
    }
  }
}
