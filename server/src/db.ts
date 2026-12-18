export interface UserRow {
  id: string;
  username: string;
  display_name: string;
  pw_hash: string;
  recovery_hash: string;
  invisible: 0 | 1;
  invisible_since: number | null;
  default_visibility: "full" | "status";
  created_at: number;
  last_seen: number | null;
}

export interface FriendRequestRow {
  id: string;
  from_id: string;
  to_id: string;
  created_at: number;
}

export type VisibilityLevel = "full" | "status" | "hidden";

export interface SessionRow {
  token_hash: string;
  user_id: string;
  device_name: string | null;
  created_at: number;
  last_used_at: number;
}

const MIGRATIONS: string[] = [
  // version 1. Hashes are hex TEXT. No presence (app, state, idle) is ever stored.
  `
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    pw_hash TEXT NOT NULL,
    recovery_hash TEXT NOT NULL,
    invisible INTEGER NOT NULL DEFAULT 0,
    invisible_since INTEGER,
    default_visibility TEXT NOT NULL DEFAULT 'full',
    created_at INTEGER NOT NULL,
    last_seen INTEGER
  );
  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    device_name TEXT,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL
  );
  CREATE INDEX sessions_user ON sessions(user_id);
  CREATE TABLE friendships (
    user_a TEXT NOT NULL,
    user_b TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_a, user_b)
  );
  CREATE INDEX friendships_b ON friendships(user_b);
  CREATE TABLE friend_requests (
    id TEXT PRIMARY KEY,
    from_id TEXT NOT NULL,
    to_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (from_id, to_id)
  );
  CREATE INDEX friend_requests_to ON friend_requests(to_id);
  CREATE TABLE blocks (
    blocker_id TEXT NOT NULL,
    blocked_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (blocker_id, blocked_id)
  );
  CREATE TABLE visibility (
    owner_id TEXT NOT NULL,
    viewer_id TEXT NOT NULL,
    level TEXT NOT NULL,
    PRIMARY KEY (owner_id, viewer_id)
  );
  CREATE TABLE pending_offline (
    user_id TEXT PRIMARY KEY,
    deadline INTEGER NOT NULL,
    disconnected_at INTEGER NOT NULL
  );
  `,
];

/**
 * Durable Object SQLite rejects PRAGMA user_version (SQLITE_AUTH), so the schema
 * version lives in a one-row table instead.
 */
export function migrate(sql: SqlStorage): void {
  sql.exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)");
  const row = sql.exec("SELECT version FROM schema_version").toArray()[0];
  const current = row ? (row.version as number) : 0;
  if (!row) sql.exec("INSERT INTO schema_version (version) VALUES (0)");
  for (let v = current; v < MIGRATIONS.length; v++) {
    sql.exec(MIGRATIONS[v]);
    sql.exec("UPDATE schema_version SET version = ?", v + 1);
  }
}

export class Store {
  constructor(private sql: SqlStorage) {}

  /** Returns false if the username is already taken. */
  createUser(u: {
    id: string;
    username: string;
    displayName: string;
    pwHash: string;
    recoveryHash: string;
    now: number;
  }): boolean {
    try {
      this.sql.exec(
        `INSERT INTO users (id, username, display_name, pw_hash, recovery_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        u.id,
        u.username,
        u.displayName,
        u.pwHash,
        u.recoveryHash,
        u.now,
      );
      return true;
    } catch (e) {
      if (String(e).includes("UNIQUE")) return false;
      throw e;
    }
  }

  userByUsername(username: string): UserRow | null {
    return (this.sql.exec("SELECT * FROM users WHERE username = ?", username).toArray()[0] ??
      null) as unknown as UserRow | null;
  }

  userById(id: string): UserRow | null {
    return (this.sql.exec("SELECT * FROM users WHERE id = ?", id).toArray()[0] ??
      null) as unknown as UserRow | null;
  }

  createSession(s: { tokenHash: string; userId: string; deviceName: string | null; now: number }) {
    this.sql.exec(
      `INSERT INTO sessions (token_hash, user_id, device_name, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?)`,
      s.tokenHash,
      s.userId,
      s.deviceName,
      s.now,
      s.now,
    );
  }

  sessionByHash(tokenHash: string): SessionRow | null {
    return (this.sql.exec("SELECT * FROM sessions WHERE token_hash = ?", tokenHash).toArray()[0] ??
      null) as unknown as SessionRow | null;
  }

  deleteSession(tokenHash: string) {
    this.sql.exec("DELETE FROM sessions WHERE token_hash = ?", tokenHash);
  }

  /** Spec §6.5: last_used_at is written at most once a day. */
  touchSession(tokenHash: string, now: number, lastUsed: number) {
    if (now - lastUsed < 24 * 60 * 60 * 1000) return;
    this.sql.exec("UPDATE sessions SET last_used_at = ? WHERE token_hash = ?", now, tokenHash);
  }

  /** Deletes the user's sessions (all, or all but one) and returns the revoked token hashes. */
  revokeSessions(userId: string, exceptTokenHash?: string): string[] {
    const rows = this.sql
      .exec("SELECT token_hash FROM sessions WHERE user_id = ?", userId)
      .toArray()
      .map((r) => r.token_hash as string)
      .filter((h) => h !== exceptTokenHash);
    for (const h of rows) this.deleteSession(h);
    return rows;
  }

  setPassword(userId: string, pwHash: string) {
    this.sql.exec("UPDATE users SET pw_hash = ? WHERE id = ?", pwHash, userId);
  }

  setRecoveryHash(userId: string, recoveryHash: string) {
    this.sql.exec("UPDATE users SET recovery_hash = ? WHERE id = ?", recoveryHash, userId);
  }

  // ---- friends -----------------------------------------------------------

  private ids(query: string, ...args: string[]): string[] {
    return this.sql
      .exec(query, ...args)
      .toArray()
      .map((r) => r.id as string);
  }

  /** Ids of the user's friends, oldest friendship first. */
  friendIds(userId: string): string[] {
    return this.ids(
      `SELECT CASE WHEN user_a = ?1 THEN user_b ELSE user_a END AS id
       FROM friendships WHERE user_a = ?1 OR user_b = ?1 ORDER BY created_at, id`,
      userId,
    );
  }

  friends(userId: string): UserRow[] {
    return this.usersByIds(this.friendIds(userId));
  }

  usersByIds(ids: string[]): UserRow[] {
    return ids.map((id) => this.userById(id)).filter((u): u is UserRow => u !== null);
  }

  friendCount(userId: string): number {
    return this.sql
      .exec("SELECT COUNT(*) AS n FROM friendships WHERE user_a = ?1 OR user_b = ?1", userId)
      .one().n as number;
  }

  areFriends(x: string, y: string): boolean {
    const [a, b] = x < y ? [x, y] : [y, x];
    return (
      this.sql.exec("SELECT 1 FROM friendships WHERE user_a = ? AND user_b = ?", a, b).toArray()
        .length > 0
    );
  }

  addFriendship(x: string, y: string, now: number) {
    const [a, b] = x < y ? [x, y] : [y, x];
    this.sql.exec(
      "INSERT OR IGNORE INTO friendships (user_a, user_b, created_at) VALUES (?, ?, ?)",
      a,
      b,
      now,
    );
  }

  /** Returns whether a friendship existed. Visibility rows go too, so a re-added person gets the current default. */
  removeFriendship(x: string, y: string): boolean {
    const [a, b] = x < y ? [x, y] : [y, x];
    const existed =
      this.sql.exec("DELETE FROM friendships WHERE user_a = ? AND user_b = ?", a, b).rowsWritten > 0;
    this.sql.exec(
      "DELETE FROM visibility WHERE (owner_id = ?1 AND viewer_id = ?2) OR (owner_id = ?2 AND viewer_id = ?1)",
      x,
      y,
    );
    return existed;
  }

  // ---- friend requests ---------------------------------------------------

  requestBetween(fromId: string, toId: string): FriendRequestRow | null {
    return (this.sql
      .exec("SELECT * FROM friend_requests WHERE from_id = ? AND to_id = ?", fromId, toId)
      .toArray()[0] ?? null) as unknown as FriendRequestRow | null;
  }

  requestById(id: string): FriendRequestRow | null {
    return (this.sql.exec("SELECT * FROM friend_requests WHERE id = ?", id).toArray()[0] ??
      null) as unknown as FriendRequestRow | null;
  }

  createRequest(r: { id: string; fromId: string; toId: string; now: number }) {
    this.sql.exec(
      "INSERT INTO friend_requests (id, from_id, to_id, created_at) VALUES (?, ?, ?, ?)",
      r.id,
      r.fromId,
      r.toId,
      r.now,
    );
  }

  deleteRequest(id: string) {
    this.sql.exec("DELETE FROM friend_requests WHERE id = ?", id);
  }

  /** Deletes requests in both directions between two users. */
  deleteRequestsBetween(x: string, y: string) {
    this.sql.exec(
      "DELETE FROM friend_requests WHERE (from_id = ?1 AND to_id = ?2) OR (from_id = ?2 AND to_id = ?1)",
      x,
      y,
    );
  }

  incomingRequests(userId: string): FriendRequestRow[] {
    return this.sql
      .exec("SELECT * FROM friend_requests WHERE to_id = ? ORDER BY created_at, id", userId)
      .toArray() as unknown as FriendRequestRow[];
  }

  outgoingRequests(userId: string): FriendRequestRow[] {
    return this.sql
      .exec("SELECT * FROM friend_requests WHERE from_id = ? ORDER BY created_at, id", userId)
      .toArray() as unknown as FriendRequestRow[];
  }

  /** Everyone with a pending request to or from the user. */
  requestPartnerIds(userId: string): string[] {
    return this.ids(
      `SELECT CASE WHEN from_id = ?1 THEN to_id ELSE from_id END AS id
       FROM friend_requests WHERE from_id = ?1 OR to_id = ?1`,
      userId,
    );
  }

  // ---- blocks ------------------------------------------------------------

  hasBlock(blockerId: string, blockedId: string): boolean {
    return (
      this.sql
        .exec("SELECT 1 FROM blocks WHERE blocker_id = ? AND blocked_id = ?", blockerId, blockedId)
        .toArray().length > 0
    );
  }

  /** Users the given user has blocked. */
  blockedByUser(userId: string): UserRow[] {
    return this.usersByIds(
      this.ids("SELECT blocked_id AS id FROM blocks WHERE blocker_id = ? ORDER BY created_at, blocked_id", userId),
    );
  }

  /** Everyone who is blocked by the user or has blocked the user. */
  blockPeerIds(userId: string): string[] {
    return this.ids(
      `SELECT CASE WHEN blocker_id = ?1 THEN blocked_id ELSE blocker_id END AS id
       FROM blocks WHERE blocker_id = ?1 OR blocked_id = ?1`,
      userId,
    );
  }

  /**
   * Blocks a user and removes every tie: friendship, requests and visibility rows,
   * in both directions. Idempotent.
   */
  addBlock(blockerId: string, blockedId: string, now: number) {
    this.sql.exec(
      "INSERT OR IGNORE INTO blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)",
      blockerId,
      blockedId,
      now,
    );
    this.removeFriendship(blockerId, blockedId);
    this.deleteRequestsBetween(blockerId, blockedId);
    this.sql.exec(
      "DELETE FROM visibility WHERE (owner_id = ?1 AND viewer_id = ?2) OR (owner_id = ?2 AND viewer_id = ?1)",
      blockerId,
      blockedId,
    );
  }

  removeBlock(blockerId: string, blockedId: string) {
    this.sql.exec(
      "DELETE FROM blocks WHERE blocker_id = ? AND blocked_id = ?",
      blockerId,
      blockedId,
    );
  }

  // ---- visibility and settings --------------------------------------------

  /** Explicit per-viewer levels the owner has set. */
  explicitLevels(ownerId: string): Map<string, VisibilityLevel> {
    const out = new Map<string, VisibilityLevel>();
    for (const r of this.sql
      .exec("SELECT viewer_id, level FROM visibility WHERE owner_id = ?", ownerId)
      .toArray()) {
      out.set(r.viewer_id as string, r.level as VisibilityLevel);
    }
    return out;
  }

  setVisibility(ownerId: string, viewerId: string, level: VisibilityLevel) {
    this.sql.exec(
      `INSERT INTO visibility (owner_id, viewer_id, level) VALUES (?, ?, ?)
       ON CONFLICT (owner_id, viewer_id) DO UPDATE SET level = excluded.level`,
      ownerId,
      viewerId,
      level,
    );
  }

  /** Records a level only if the owner has no explicit one for that viewer yet. */
  initVisibility(ownerId: string, viewerId: string, level: VisibilityLevel) {
    this.sql.exec(
      "INSERT OR IGNORE INTO visibility (owner_id, viewer_id, level) VALUES (?, ?, ?)",
      ownerId,
      viewerId,
      level,
    );
  }

  setInvisible(userId: string, invisible: boolean, since: number | null) {
    this.sql.exec(
      "UPDATE users SET invisible = ?, invisible_since = ? WHERE id = ?",
      invisible ? 1 : 0,
      since,
      userId,
    );
  }

  setDefaultVisibility(userId: string, level: "full" | "status") {
    this.sql.exec("UPDATE users SET default_visibility = ? WHERE id = ?", level, userId);
  }

  setDisplayName(userId: string, name: string) {
    this.sql.exec("UPDATE users SET display_name = ? WHERE id = ?", name, userId);
  }

  /** Schedules the user's offline broadcast. An earlier pending row for the same disconnect is kept. */
  addPendingOffline(userId: string, deadline: number, disconnectedAt: number) {
    this.sql.exec(
      "INSERT OR IGNORE INTO pending_offline (user_id, deadline, disconnected_at) VALUES (?, ?, ?)",
      userId,
      deadline,
      disconnectedAt,
    );
  }

  /** Pending offline rows whose grace period is over. */
  duePendingOffline(now: number): { user_id: string; disconnected_at: number }[] {
    return this.sql
      .exec("SELECT user_id, disconnected_at FROM pending_offline WHERE deadline <= ? ORDER BY deadline", now)
      .toArray() as { user_id: string; disconnected_at: number }[];
  }

  /** The earliest pending offline deadline, or null. */
  nextPendingDeadline(): number | null {
    const row = this.sql.exec("SELECT MIN(deadline) AS d FROM pending_offline").one();
    return (row.d as number | null) ?? null;
  }

  /** Written once when the user goes offline. */
  setLastSeen(userId: string, at: number) {
    this.sql.exec("UPDATE users SET last_seen = ? WHERE id = ?", at, userId);
  }

  /** The user reconnected, so any scheduled offline no longer applies. */
  clearPendingOffline(userId: string) {
    this.sql.exec("DELETE FROM pending_offline WHERE user_id = ?", userId);
  }

  /** Removes every row that references the user. */
  deleteUser(userId: string) {
    const s = this.sql;
    s.exec("DELETE FROM sessions WHERE user_id = ?", userId);
    s.exec("DELETE FROM friendships WHERE user_a = ? OR user_b = ?", userId, userId);
    s.exec("DELETE FROM friend_requests WHERE from_id = ? OR to_id = ?", userId, userId);
    s.exec("DELETE FROM blocks WHERE blocker_id = ? OR blocked_id = ?", userId, userId);
    s.exec("DELETE FROM visibility WHERE owner_id = ? OR viewer_id = ?", userId, userId);
    s.exec("DELETE FROM pending_offline WHERE user_id = ?", userId);
    s.exec("DELETE FROM users WHERE id = ?", userId);
  }
}
