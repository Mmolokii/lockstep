import type {
  AppendResult,
  DeleteResult,
  DocumentStore,
  RecentlyEnded,
  SavedDocument,
} from "@lockstep/db/store";

/** A write waiting for the test to decide its outcome. */
export interface HeldWrite {
  readonly update: Uint8Array;
  readonly epoch: number;
  commit(): Promise<void>;
  fail(error?: Error): Promise<void>;
  refuse(kind: "superseded" | "deleted"): Promise<void>;
}

/**
 * A store whose writes wait until the test lets them finish, to put events in
 * an exact order around a commit. What the SQL does is tested against Postgres.
 */
export class HeldStore implements DocumentStore {
  /** Writes started and not yet finished. */
  readonly held: HeldWrite[] = [];
  readonly committed: Uint8Array[] = [];
  epoch = 0;
  /** Commit every write as soon as it starts. */
  auto = false;
  /** Refuse every write, as if Postgres were unreachable. */
  down = false;

  snapshot: SavedDocument["snapshot"];
  /** Updates up to here have been deleted, so loading can't return them. */
  deletedUpto = 0;
  /** Loads wait for this, if it's set. */
  loadGate: Promise<void> | undefined;

  /** No document at all: loading finds nothing. */
  missing = false;

  /** What a check for ended access finds. */
  ended: RecentlyEnded["grants"] = [];
  /** The `since` of every check so far. */
  readonly checks: (Date | undefined)[] = [];

  async endedGrants(since?: Date): Promise<RecentlyEnded> {
    this.checks.push(since);
    if (this.down) throw new Error("down");
    return { asOf: new Date(), grants: this.ended };
  }

  async load(): Promise<SavedDocument | undefined> {
    if (this.missing) return undefined;
    this.epoch += 1;
    const { epoch, snapshot } = this;
    await this.loadGate;
    return {
      epoch,
      snapshot,
      lastSeq: this.committed.length,
      updates: this.committed
        .map((update, i) => ({ seq: i + 1, update }))
        .slice(Math.max(snapshot?.uptoSeq ?? 0, this.deletedUpto)),
    };
  }

  async saveSnapshot(_d: string, _e: number, uptoSeq: number, state: Uint8Array): Promise<boolean> {
    this.snapshot = { uptoSeq, state };
    return true;
  }

  async deleteCovered(_d: string, _e: number, uptoSeq: number): Promise<DeleteResult> {
    const updates = uptoSeq - this.deletedUpto;
    this.deletedUpto = uptoSeq;
    return { kind: "deleted", updates };
  }

  append(_docId: string, epoch: number, update: Uint8Array): Promise<AppendResult> {
    const stored = (): AppendResult => {
      this.committed.push(update);
      return { kind: "stored", seq: this.committed.length };
    };
    if (this.down) return Promise.reject(new Error("down"));
    if (this.auto) return Promise.resolve(stored());
    return new Promise((resolve, reject) => {
      const finish = async (act: () => void) => {
        this.held.splice(this.held.indexOf(write), 1);
        act();
        // Let the writer react before the test looks.
        for (let i = 0; i < 5; i++) await Promise.resolve();
      };
      const write: HeldWrite = {
        update,
        epoch,
        commit: () => finish(() => resolve(stored())),
        fail: (error = new Error("down")) => finish(() => reject(error)),
        refuse: (kind) => finish(() => resolve({ kind })),
      };
      this.held.push(write);
    });
  }

  /** The write in progress. Fails if there isn't exactly one: writes never overlap. */
  get only(): HeldWrite {
    const [write] = this.held;
    if (write === undefined || this.held.length !== 1) {
      throw new Error(`expected 1 write in progress, found ${this.held.length}`);
    }
    return write;
  }
}
