import { type AwarenessEntry, encode, encodeAwarenessUpdate } from "@lockstep/protocol";
import * as Y from "yjs";

/** What a room needs from a connection: somewhere to send frames. */
export interface RoomMember {
  deliver(frame: Uint8Array): void;
}

/**
 * One document's in-memory state and the connections editing it.
 *
 * M3 keeps rooms for the life of the process. Persistence (M4) and idle
 * eviction (#63) come later; until then a server restart loses only what
 * no client holds, and clients resend their state on reconnect.
 */
export class Room {
  readonly doc = new Y.Doc();
  private readonly members = new Set<RoomMember>();

  constructor() {
    // Every applied update goes to everyone except the connection it came from,
    // which is passed as the transaction origin.
    this.doc.on("update", (update: Uint8Array, origin: unknown) => {
      const frame = encode({ type: "sync-update", update });
      for (const member of this.members) {
        if (member !== origin) member.deliver(frame);
      }
    });
  }

  join(member: RoomMember): void {
    this.members.add(member);
  }

  /** Removes the member, and its presence if it had any (#34). */
  leave(member: RoomMember): void {
    this.members.delete(member);
    for (const [clientID, owner] of this.awarenessOwners) {
      if (owner.member !== member) continue;
      this.awarenessOwners.delete(clientID);
      this.presence.delete(clientID);
      // y-protocols removes a client with a null state at a higher clock.
      this.broadcastAwareness({ clientID, clock: owner.clock + 1, state: "null" }, member);
    }
  }

  /** Awareness client ID → the connection that owns it, and its latest clock. */
  private readonly awarenessOwners = new Map<number, { member: RoomMember; clock: number }>();
  /** The latest non-null state per client ID: what a newcomer is sent. */
  private readonly presence = new Map<number, AwarenessEntry>();

  /** The connection that owns an awareness client ID, if any. */
  awarenessOwner(clientID: number): RoomMember | undefined {
    return this.awarenessOwners.get(clientID)?.member;
  }

  /** Records a member's awareness entry and relays it to everyone else. */
  updatePresence(member: RoomMember, entry: AwarenessEntry): void {
    const owner = this.awarenessOwners.get(entry.clientID);
    const clock = Math.max(entry.clock, owner?.clock ?? 0);
    this.awarenessOwners.set(entry.clientID, { member, clock });
    if (entry.state === "null") this.presence.delete(entry.clientID);
    else if (entry.clock >= (this.presence.get(entry.clientID)?.clock ?? 0)) {
      this.presence.set(entry.clientID, entry);
    }
    this.broadcastAwareness(entry, member);
  }

  /** Everyone's current presence, as one awareness payload, or undefined if nobody has any. */
  presenceSnapshot(): Uint8Array | undefined {
    if (this.presence.size === 0) return undefined;
    return encodeAwarenessUpdate([...this.presence.values()]);
  }

  private broadcastAwareness(entry: AwarenessEntry, from: RoomMember): void {
    const frame = encode({ type: "awareness", update: encodeAwarenessUpdate([entry]) });
    for (const member of this.members) {
      if (member !== from) member.deliver(frame);
    }
  }

  get size(): number {
    return this.members.size;
  }

  stateVector(): Uint8Array {
    return Y.encodeStateVector(this.doc);
  }
}

export class RoomRegistry {
  private readonly rooms = new Map<string, Room>();

  /** The room for `docId`, created on first use. */
  get(docId: string): Room {
    let room = this.rooms.get(docId);
    if (room === undefined) {
      room = new Room();
      this.rooms.set(docId, room);
    }
    return room;
  }

  get count(): number {
    return this.rooms.size;
  }
}
