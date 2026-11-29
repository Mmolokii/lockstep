import { encode } from "@lockstep/protocol";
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

  leave(member: RoomMember): void {
    this.members.delete(member);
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
