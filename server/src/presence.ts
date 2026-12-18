import { stripUnsafe } from "./auth";
import type { Level } from "./graph";
import type { PresenceView, PublicUser } from "./protocol";

/** One connected device's own presence. Lives on its WebSocket attachment, never on disk. */
export interface DevicePresence {
  deviceId: string;
  state: "active" | "idle";
  app: string | null;
  appSince: number | null;
  /** Server-clock time of the last input, derived from the client's idleSeconds. */
  lastInputAt: number;
}

/** A user's presence across all their devices. */
export interface Merged {
  state: "online" | "idle";
  app: string | null;
  appSince: number | null;
  idleSince: number | null;
}

export const APP_NAME_MAX = 64;
/** A claimed time-in-app is capped at a day: it only restores a timer across a reconnect. */
const MAX_APP_SECONDS = 24 * 60 * 60;

/** Trim, drop control characters and lone surrogates, cut to 64 code points; an empty name becomes null. */
export function cleanApp(app: string | null): string | null {
  if (app === null) return null;
  const s = Array.from(stripUnsafe(app).trim()).slice(0, APP_NAME_MAX).join("").trim();
  return s === "" ? null : s;
}

export function applyUpdate(
  prev: DevicePresence | null,
  msg: { deviceId: string; state: "active" | "idle"; app: string | null; idleSeconds: number; appSeconds?: number },
  now: number,
): DevicePresence {
  const app = cleanApp(msg.app);
  const claimed = msg.appSeconds === undefined ? now : now - Math.min(msg.appSeconds, MAX_APP_SECONDS) * 1000;
  const appSince = app === null ? null : prev && prev.app === app && prev.appSince !== null ? prev.appSince : claimed;
  return {
    deviceId: msg.deviceId,
    state: msg.state,
    app,
    appSince,
    lastInputAt: now - msg.idleSeconds * 1000,
  };
}

/**
 * Online if any device is active (app from the active device with the latest input).
 * Idle only if every device is idle, with idleSince the latest input across devices.
 */
export function mergeDevices(devs: DevicePresence[]): Merged | null {
  if (devs.length === 0) return null;
  const latest = (list: DevicePresence[]) => list.reduce((a, b) => (b.lastInputAt > a.lastInputAt ? b : a));
  const active = devs.filter((d) => d.state === "active");
  if (active.length > 0) {
    const best = latest(active);
    return { state: "online", app: best.app, appSince: best.appSince, idleSince: null };
  }
  return { state: "idle", app: null, appSince: null, idleSince: latest(devs).lastInputAt };
}

/** What one viewer may see of one owner. All visibility rules live here. */
export function redact(
  user: PublicUser,
  merged: Merged | null,
  o: { level: Level; invisibleSince: number | null; lastSeen: number | null },
): PresenceView {
  const base = { id: user.id, username: user.username, displayName: user.displayName };
  const offline = (lastSeen: number | null): PresenceView => ({
    ...base,
    state: "offline",
    app: null,
    appSince: null,
    idleSince: null,
    lastSeen,
  });
  if (o.level === "hidden") return offline(null);
  if (o.invisibleSince !== null) return offline(o.invisibleSince);
  if (merged === null) return offline(o.lastSeen);
  const showApp = o.level === "full";
  return {
    ...base,
    state: merged.state,
    app: showApp ? merged.app : null,
    appSince: showApp ? merged.appSince : null,
    idleSince: merged.idleSince,
    lastSeen: null,
  };
}
