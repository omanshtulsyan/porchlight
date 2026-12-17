#!/usr/bin/env node
// Fake Porchlight friend: signs up (or logs in), optionally befriends someone,
// then streams scripted presence and prints what it sees.
import { parseArgs } from "node:util";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { prehash } from "./lib.mjs";

const CYCLE_APPS = ["VS Code", "Google Chrome", "Spotify", "War Thunder", "Figma"];
const IDLE_AFTER_SECONDS = 30;

const { values: opts } = parseArgs({
  options: {
    server: { type: "string", default: "http://127.0.0.1:8787" },
    username: { type: "string" },
    password: { type: "string" },
    befriend: { type: "string" },
    script: { type: "string", default: "cycle" },
    interval: { type: "string", default: "20" },
    app: { type: "string", default: "VS Code" },
  },
});

if (!opts.username || !opts.password) {
  console.error(
    "usage: node index.mjs --server URL --username NAME --password PW " +
      "[--befriend user:password] [--script cycle|idle|static] [--interval 20] [--app NAME]",
  );
  process.exit(2);
}
if (!["cycle", "idle", "static"].includes(opts.script)) {
  console.error(`unknown --script "${opts.script}" (cycle, idle or static)`);
  process.exit(2);
}
const interval = Number(opts.interval);
if (!(interval > 0)) {
  console.error("--interval must be a positive number of seconds");
  process.exit(2);
}

const server = opts.server.replace(/\/+$/, "");
const tag = `[${opts.username}]`;
const log = (msg) => console.log(`${tag} ${msg}`);

async function api(method, path, { token, body } = {}) {
  const res = await fetch(server + path, {
    method,
    headers: {
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`${method} ${path} -> ${res.status} ${data?.error?.code ?? ""}`);
    err.code = data?.error?.code;
    throw err;
  }
  return data;
}

/**
 * Logs in, or signs up when the account does not exist yet. Login goes first so
 * repeat runs never touch the 5/hour signup limiter. Returns the session token.
 */
async function signIn(username, password) {
  const passwordHash = await prehash(username, password);
  try {
    return (await api("POST", "/v1/login", { body: { username, passwordHash, deviceName: "fake-friend" } })).token;
  } catch (e) {
    if (e.code !== "invalid_credentials") throw e;
  }
  try {
    return (await api("POST", "/v1/signup", { body: { username, passwordHash } })).token;
  } catch (e) {
    if (e.code === "username_taken") throw new Error(`${username} exists but the password is wrong`);
    throw e;
  }
}

/** Sends a request from `token` to `target`, then accepts it as the target. */
async function befriend(token, target) {
  const sep = target.indexOf(":");
  if (sep < 1) throw new Error('--befriend must look like "username:password"');
  const otherName = target.slice(0, sep);
  const otherToken = await signIn(otherName, target.slice(sep + 1));
  try {
    await api("POST", "/v1/friends/requests", { token, body: { username: otherName } });
  } catch (e) {
    if (e.code === "already_friends") return log(`already friends with ${otherName}`);
    throw e;
  }
  const graph = await api("GET", "/v1/graph", { token: otherToken });
  const mine = (await api("GET", "/v1/me", { token })).user;
  const req = graph.incoming.find((r) => r.user.id === mine.id);
  if (req) await api("POST", `/v1/friends/requests/${req.id}/accept`, { token: otherToken });
  log(`now friends with ${otherName}`);
}

function describe(p, now) {
  if (p.state === "online") return `online${p.app ? ` · ${p.app}` : ""}`;
  if (p.state === "idle") {
    const mins = p.idleSince ? Math.max(0, Math.floor((now - p.idleSince) / 60000)) : 0;
    return `idle ${mins}m`;
  }
  const seen = p.lastSeen
    ? new Date(p.lastSeen).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })
    : "never";
  return `offline (last seen ${seen})`;
}

/** What to report at `elapsed` seconds into the run (`tick` counts update intervals). */
function scriptedState(script, elapsed, tick) {
  if (script === "cycle") {
    return { state: "active", app: CYCLE_APPS[tick % CYCLE_APPS.length], idleSeconds: 0 };
  }
  if (script === "idle") {
    return elapsed < IDLE_AFTER_SECONDS
      ? { state: "active", app: opts.app, idleSeconds: 0 }
      : { state: "idle", app: opts.app, idleSeconds: Math.round(elapsed - IDLE_AFTER_SECONDS) + 300 };
  }
  return { state: "active", app: opts.app, idleSeconds: 0 };
}

const deviceId = randomUUID();
const startedAt = Date.now();
let token;
let ws = null;
let timers = [];
let stopping = false;
let tick = 0;
let backoff = 1000;

function clearTimers() {
  timers.forEach(clearInterval);
  timers = [];
}

function connect() {
  ws = new WebSocket(server.replace(/^http/, "ws") + "/ws", { headers: { Authorization: `Bearer ${token}` } });
  const mine = ws;
  const send = (m) => mine.readyState === WebSocket.OPEN && mine.send(JSON.stringify(m));

  mine.on("open", () => {
    backoff = 1000;
    const s = scriptedState(opts.script, 0, tick);
    send({ t: "hello", v: 1, deviceId, ...s });
    if (opts.script !== "static") {
      timers.push(
        setInterval(() => {
          tick += 1;
          send({ t: "update", ...scriptedState(opts.script, (Date.now() - startedAt) / 1000, tick) });
        }, interval * 1000),
      );
    }
    timers.push(setInterval(() => mine.readyState === WebSocket.OPEN && mine.send("ping"), 60000));
  });

  mine.on("message", (data) => {
    let m;
    try {
      m = JSON.parse(data.toString());
    } catch {
      return; // "pong"
    }
    if (m.t === "snapshot") m.people.forEach((p) => log(`sees ${p.username}: ${describe(p, m.now)}`));
    else if (m.t === "presence") log(`sees ${m.p.username}: ${describe(m.p, m.now)}`);
    else if (m.t === "error") log(`server error: ${m.code}`);
  });

  mine.on("error", (e) => log(`socket error: ${e.message}`));
  mine.on("close", (code) => {
    clearTimers();
    if (stopping) return;
    if (code === 4000) {
      log("upgrade required, giving up");
      process.exit(1);
    }
    log(`disconnected (${code}), reconnecting in ${backoff / 1000}s`);
    setTimeout(connect, backoff);
    backoff = Math.min(backoff * 2, 30000);
  });
}

function shutdown() {
  if (stopping) return;
  stopping = true;
  clearTimers();
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.once("close", () => process.exit(0));
    ws.send(JSON.stringify({ t: "bye" }));
    setTimeout(() => process.exit(0), 2000).unref();
  } else {
    process.exit(0);
  }
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

try {
  token = await signIn(opts.username, opts.password);
  log("signed in");
  if (opts.befriend) await befriend(token, opts.befriend);
} catch (e) {
  console.error(`${tag} ${e.message}`);
  process.exit(1);
}
connect();
