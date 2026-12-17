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
