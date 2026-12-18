import { describe, expect, it } from "vitest";
import clientBye from "../../protocol/fixtures/client_bye.json";
import clientHello from "../../protocol/fixtures/client_hello.json";
import clientHelloTimer from "../../protocol/fixtures/client_hello_timer.json";
import clientUpdate from "../../protocol/fixtures/client_update.json";
import serverPresence from "../../protocol/fixtures/server_presence.json";
import serverSnapshot from "../../protocol/fixtures/server_snapshot.json";
import { cleanName } from "../src/auth";
import { applyUpdate, cleanApp, mergeDevices, redact, type DevicePresence, type Merged } from "../src/presence";
import { parseClientMsg } from "../src/protocol";
import { HttpError } from "../src/util";

const act = (app: string, lastInputAt: number): DevicePresence => ({
  deviceId: app,
  state: "active",
  app,
  appSince: 1,
  lastInputAt,
});
const idl = (app: string, lastInputAt: number): DevicePresence => ({
  deviceId: app,
  state: "idle",
  app,
  appSince: 1,
  lastInputAt,
});

const u = { id: "u1", username: "rahul", displayName: "Rahul" };
const online: Merged = { state: "online", app: "VS Code", appSince: 100, idleSince: null };

describe("applyUpdate", () => {
  const first = { deviceId: "d1", state: "active", app: "VS Code", idleSeconds: 2 } as const;

  it("derives lastInputAt and appSince from the server clock", () => {
    expect(applyUpdate(null, first, 10_000)).toEqual({
      deviceId: "d1",
      state: "active",
      app: "VS Code",
      appSince: 10_000,
      lastInputAt: 8_000,
    });
  });

  it("keeps appSince while the app is unchanged and resets it when the app changes", () => {
    const d = applyUpdate(null, first, 10_000);
    expect(applyUpdate(d, { ...first, idleSeconds: 0 }, 20_000).appSince).toBe(10_000);
    expect(applyUpdate(d, { ...first, app: "Chrome", idleSeconds: 0 }, 20_000).appSince).toBe(20_000);
  });

  it("has no appSince without an app", () => {
    expect(applyUpdate(null, { ...first, app: null }, 5).appSince).toBeNull();
  });

  it("sanitises odd app names", () => {
    expect(applyUpdate(null, { ...first, app: " \u0007 " }, 0).app).toBeNull();
    expect(applyUpdate(null, { ...first, app: "x".repeat(200) }, 0).app).toHaveLength(64);
    expect(applyUpdate(null, { ...first, app: "  Fi\u0000nder\n " }, 0).app).toBe("Finder");
  });
});

describe("mergeDevices", () => {
  it("is null with no devices", () => {
    expect(mergeDevices([])).toBeNull();
  });

  it("is online with the app of the active device when another is idle", () => {
    expect(mergeDevices([act("VS Code", 100), idl("Spotify", 50)])).toEqual({
      state: "online",
      app: "VS Code",
      appSince: expect.any(Number),
      idleSince: null,
    });
  });

  it("takes the app from the active device with the latest input", () => {
    expect(mergeDevices([act("A", 100), act("B", 300), act("C", 200)])?.app).toBe("B");
  });

  it("is idle only when every device is idle, with idleSince the latest input", () => {
    expect(mergeDevices([idl("A", 100), idl("B", 300)])).toEqual({
      state: "idle",
      app: null,
      appSince: null,
      idleSince: 300,
    });
  });
});

describe("redact", () => {
  it("hides app and appSince at status level", () => {
    const v = redact(u, online, { level: "status", invisibleSince: null, lastSeen: null });
    expect(v).toMatchObject({ state: "online", app: null, appSince: null });
  });

  it("shows everything at full level", () => {
    expect(redact(u, online, { level: "full", invisibleSince: null, lastSeen: null })).toMatchObject({
      state: "online",
      app: "VS Code",
      appSince: 100,
    });
  });

  it("hidden is offline with no lastSeen", () => {
    expect(redact(u, online, { level: "hidden", invisibleSince: null, lastSeen: 5 })).toMatchObject({
      state: "offline",
      lastSeen: null,
      app: null,
    });
  });

  it("invisible is offline with lastSeen = invisibleSince", () => {
    expect(redact(u, online, { level: "full", invisibleSince: 777, lastSeen: 5 })).toMatchObject({
      state: "offline",
      lastSeen: 777,
      app: null,
    });
  });

  it("hidden wins over invisible", () => {
    expect(redact(u, online, { level: "hidden", invisibleSince: 777, lastSeen: 5 }).lastSeen).toBeNull();
  });

  it("no connection is offline with the real lastSeen", () => {
    expect(redact(u, null, { level: "full", invisibleSince: null, lastSeen: 5 })).toMatchObject({
      state: "offline",
      lastSeen: 5,
    });
  });

  it("idle hides the app and shows idleSince", () => {
    const idle: Merged = { state: "idle", app: null, appSince: null, idleSince: 42 };
    expect(redact(u, idle, { level: "full", invisibleSince: null, lastSeen: null })).toMatchObject({
      state: "idle",
      app: null,
      idleSince: 42,
    });
  });
});

describe("fixtures", () => {
  it("every client fixture parses", () => {
    for (const f of [clientHello, clientHelloTimer, clientUpdate, clientBye]) {
      expect(parseClientMsg(JSON.stringify(f))).toEqual(f);
    }
  });

  it("redact reproduces server_presence.json", () => {
    const p = serverPresence.p;
    const merged: Merged = { state: "online", app: p.app, appSince: p.appSince, idleSince: null };
    expect(redact({ id: p.id, username: p.username, displayName: p.displayName }, merged, {
      level: "full",
      invisibleSince: null,
      lastSeen: null,
    })).toEqual(p);
  });

  it("redact reproduces every person in server_snapshot.json", () => {
    const [on, idle, off] = serverSnapshot.people;
    const who = (p: typeof on) => ({ id: p.id, username: p.username, displayName: p.displayName });
    const o = { level: "full", invisibleSince: null, lastSeen: null } as const;
    expect(redact(who(on), { state: "online", app: on.app, appSince: on.appSince, idleSince: null }, o)).toEqual(on);
    expect(redact(who(idle), { state: "idle", app: null, appSince: null, idleSince: idle.idleSince }, o)).toEqual(idle);
    expect(redact(who(off), null, { ...o, lastSeen: off.lastSeen })).toEqual(off);
  });
});

describe("parseClientMsg", () => {
  const bad = (s: string) => {
    try {
      parseClientMsg(s);
    } catch (e) {
      expect(e).toBeInstanceOf(HttpError);
      expect((e as HttpError).code).toBe("invalid_message");
      expect((e as HttpError).status).toBe(400);
      return;
    }
    throw new Error("expected parseClientMsg to throw for " + s);
  };

  it("rejects malformed frames", () => {
    bad("nope");
    bad("[]");
    bad("null");
    bad('{"t":"zzz"}');
    bad('{"t":"update","state":"asleep","app":null,"idleSeconds":0}');
    bad('{"t":"update","state":"idle","app":5,"idleSeconds":0}');
    bad('{"t":"update","state":"idle","app":null,"idleSeconds":-1}');
    bad('{"t":"update","state":"idle","app":null,"idleSeconds":"3"}');
    bad('{"t":"hello","v":"1","deviceId":"d","state":"idle","app":null,"idleSeconds":0}');
    bad('{"t":"hello","v":1,"deviceId":"","state":"idle","app":null,"idleSeconds":0}');
    bad('{"t":"update","state":"idle","app":"' + "x".repeat(5000) + '","idleSeconds":0}');
  });
});

describe("cleanApp unicode safety", () => {
  it("cuts by code points, never splitting a surrogate pair", () => {
    const out = cleanApp("a" + "\u{1F3B5}".repeat(100))!;
    expect(Array.from(out)).toHaveLength(64);
    expect(out.endsWith("\u{1F3B5}")).toBe(true);
    expect(() => JSON.parse(JSON.stringify(out))).not.toThrow();
    expect(JSON.stringify(out)).not.toMatch(/\\ud[89a-f]/i);
  });
  it("drops lone surrogates", () => {
    expect(cleanApp("ab\ud83c")).toBe("ab");
    expect(cleanApp("\udc00x\ud800y")).toBe("xy");
    expect(cleanApp("\ud83c")).toBeNull();
  });
  it("keeps valid pairs intact", () => {
    expect(cleanApp("Music \u{1F3B5}")).toBe("Music \u{1F3B5}");
  });
  it("cleanName also drops lone surrogates", () => {
    expect(cleanName("Sam\ud83c")).toBe("Sam");
  });

  it("cleanName drops invisible format characters", () => {
    expect(cleanName("\u200eWhatsApp")).toBe("WhatsApp");
  });
});
