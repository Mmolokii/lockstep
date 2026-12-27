interface Owed {
  /** The newest batch holding something this member sent. */
  newest: number;
  /** The oldest batch it still needs an ack for. */
  oldest: number | undefined;
  /** What `newest` was at its last ping: no ack may go out before this batch is stored. */
  fence: number;
}

/**
 * Decides who gets an `ack`, and when (RFC 0002, "When to send an ack").
 *
 * An ack's state vector proves inserts are stored, but deletes don't show in a
 * state vector. The client covers those with a ping: it takes the first ack
 * after the pong to mean its earlier deletes are stored (ADR 0017). So once a
 * member has pinged, it gets no ack until everything it sent before that ping
 * is stored.
 */
export class AckLedger<M> {
  private readonly members = new Map<M, Owed>();

  join(member: M): void {
    this.members.set(member, { newest: 0, oldest: undefined, fence: 0 });
  }

  leave(member: M): void {
    this.members.delete(member);
  }

  /** The member pinged: its next ack must cover everything it has sent so far. */
  ping(member: M): void {
    const owed = this.members.get(member);
    if (owed !== undefined) owed.fence = owed.newest;
  }

  /**
   * The member sent something held by `batch`, or an empty update (no `batch`),
   * which counts as sent with its last one. Returns true if an ack is due now.
   */
  sent(member: M, stored: number, batch?: number): boolean {
    const owed = this.members.get(member);
    if (owed === undefined) return false;
    owed.newest = Math.max(owed.newest, batch ?? 0);
    if (owed.newest <= stored) return true;
    owed.oldest ??= owed.newest;
    return false;
  }

  /** `batch` is stored, and so is everything before it. Returns the members to acknowledge. */
  stored(batch: number): M[] {
    const due: M[] = [];
    for (const [member, owed] of this.members) {
      if (owed.oldest === undefined || owed.oldest > batch || owed.fence > batch) continue;
      // Only one batch can be waiting behind the one just stored.
      owed.oldest = owed.newest > batch ? owed.newest : undefined;
      due.push(member);
    }
    return due;
  }
}
