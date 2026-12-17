import type { Store, VisibilityLevel } from "./db";

export type Level = VisibilityLevel;

interface OwnerInfo {
  defaultLevel: "full" | "status";
  explicit: Map<string, Level>;
}

/**
 * Who sees whom, and at what level. Answers come from memory until invalidate()
 * is called, so every write that changes friends, blocks or visibility must call it.
 */
export class ViewerGraph {
  private people = new Map<string, Set<string>>();
  private owners = new Map<string, OwnerInfo | null>();

  constructor(private store: Store) {}

  /** M1: friends, minus blocks in either direction. */
  peopleOf(userId: string): Set<string> {
    let set = this.people.get(userId);
    if (!set) {
      const blocked = new Set(this.store.blockPeerIds(userId));
      set = new Set(this.store.friendIds(userId).filter((id) => !blocked.has(id)));
      this.people.set(userId, set);
    }
    return set;
  }

  /** The level the owner gives the viewer: an explicit row, else the owner's default. */
  level(ownerId: string, viewerId: string): Level {
    let info = this.owners.get(ownerId);
    if (info === undefined) {
      const owner = this.store.userById(ownerId);
      info = owner
        ? { defaultLevel: owner.default_visibility, explicit: this.store.explicitLevels(ownerId) }
        : null;
      this.owners.set(ownerId, info);
    }
    if (!info) return "hidden"; // unknown owner: show nothing
    return info.explicit.get(viewerId) ?? info.defaultLevel;
  }

  invalidate(): void {
    this.people.clear();
    this.owners.clear();
  }
}
