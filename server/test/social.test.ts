import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import fixture from "../../protocol/fixtures/graph.json";
import type { Hub } from "../src/hub";
import { api, bearer, del, hub, post, put, signup, type SignedUp } from "./helpers";

const req = (from: SignedUp, username: string) =>
  post("/v1/friends/requests", { username }, from.token);
const graph = async (u: SignedUp): Promise<any> => (await api("/v1/graph", bearer(u.token))).json();

async function befriend(a: SignedUp, b: SignedUp) {
  await req(a, b.user.username);
  const r = await req(b, a.user.username);
  expect(await r.json()).toMatchObject({ status: "accepted" });
}

/** Runs fn inside the Hub with every hook call recorded. */
async function recordHooks<T>(fn: () => Promise<T>): Promise<{ result: T; calls: any[] }> {
  const calls: any[] = [];
  await runInDurableObject(hub(), (h: Hub) => {
    h.notifyGraphChanged = (ids) => void calls.push(["graph", [...ids].sort()]);
    h.broadcastPresence = (owner, viewer) => void calls.push(["presence", owner, viewer]);
  });
  const result = await fn();
  await runInDurableObject(hub(), (h: Hub) => {
    delete (h as any).notifyGraphChanged;
    delete (h as any).broadcastPresence;
  });
  return { result, calls };
}

describe("graph shape", () => {
  it("matches protocol/fixtures/graph.json", async () => {
    const [a, b] = [await signup(), await signup()];
    await befriend(a, b);
    await put(`/v1/visibility/${b.user.id}`, { level: "status" }, a.token);
    const g = await graph(a);
    expect(Object.keys(g).sort()).toEqual(Object.keys(fixture).sort());
    expect(g.me).toEqual(a.user);
    expect(Object.keys(g.friends[0]).sort()).toEqual(Object.keys(fixture.friends[0]).sort());
    const c = await signup();
    await req(c, a.user.username);
    const inc = (await graph(a)).incoming[0];
    expect(Object.keys(inc).sort()).toEqual(Object.keys(fixture.incoming[0]).sort());
    expect(Object.keys(inc.user).sort()).toEqual(Object.keys(fixture.incoming[0].user).sort());
    expect(Object.keys(g.settings).sort()).toEqual(Object.keys(fixture.settings).sort());
  });
});

describe("friend requests", () => {
  it("runs the whole request, accept, decline and remove lifecycle", async () => {
    const [a, b, c] = [await signup(), await signup(), await signup()];
    expect((await req(a, "nobody_" + a.user.username.slice(0, 8))).status).toBe(404);
    expect((await req(a, a.user.username)).status).toBe(400);
    expect(await (await req(a, b.user.username.toUpperCase())).json()).toEqual({ status: "sent" });
    expect(await (await req(a, b.user.username)).json()).toEqual({ status: "sent" }); // idempotent
    expect((await graph(b)).incoming.map((r: any) => r.user.id)).toEqual([a.user.id]);
    expect((await graph(a)).outgoing.map((r: any) => r.user.id)).toEqual([b.user.id]);

    // a mutual request auto-accepts
    expect(await (await req(b, a.user.username)).json()).toEqual({
      status: "accepted",
      friend: a.user,
    });
    expect((await graph(a)).friends.map((f: any) => f.id)).toEqual([b.user.id]);
    expect((await graph(a)).outgoing).toEqual([]);
    expect((await graph(b)).incoming).toEqual([]);
    expect((await req(a, b.user.username)).status).toBe(409);

    // only the recipient can accept; declining lets the sender ask again
    await req(c, a.user.username);
    const rq = (await graph(a)).incoming[0];
    expect(rq).toEqual({ id: expect.any(String), user: c.user, createdAt: expect.any(Number) });
    expect((await post(`/v1/friends/requests/${rq.id}/accept`, {}, c.token)).status).toBe(404);
    expect((await post(`/v1/friends/requests/${rq.id}/decline`, {}, c.token)).status).toBe(404);
    expect(await (await post(`/v1/friends/requests/${rq.id}/decline`, {}, a.token)).json()).toEqual({
      ok: true,
    });
    expect((await graph(a)).incoming).toEqual([]);
    expect(await (await req(c, a.user.username)).json()).toEqual({ status: "sent" });

    // accept returns the friend and makes it mutual
    const rq2 = (await graph(a)).incoming[0];
    expect(await (await post(`/v1/friends/requests/${rq2.id}/accept`, {}, a.token)).json()).toEqual({
      friend: c.user,
    });
    expect((await graph(c)).friends.map((f: any) => f.id)).toEqual([a.user.id]);
    expect((await post(`/v1/friends/requests/${rq2.id}/accept`, {}, a.token)).status).toBe(404);

    // remove friend, both directions
    await del(`/v1/friends/${b.user.id}`, {}, a.token);
    expect((await graph(b)).friends).toEqual([]);
    expect((await graph(a)).friends.map((f: any) => f.id)).toEqual([c.user.id]);
    expect((await del(`/v1/friends/${b.user.id}`, {}, a.token)).status).toBe(404);
  });

  it("requires a token", async () => {
    expect((await api("/v1/graph")).status).toBe(401);
    expect((await post("/v1/friends/requests", { username: "abc" })).status).toBe(401);
  });

  it("is rate limited to 50 requests a day per user", async () => {
    const a = await signup();
    for (let i = 0; i < 50; i++) expect((await req(a, `ghost_${i}_${i}x`)).status).toBe(404);
    expect((await req(a, "ghost_over")).status).toBe(429);
  });

  it("refuses to accept past the 200 friend cap", async () => {
    const [full, other] = [await signup(), await signup()];
    await runInDurableObject(hub(), (h: Hub) => {
      for (let i = 0; i < 200; i++) {
        const id = `FILLER${full.user.id}${i}`;
        // user_a < user_b is part of the contract
        const [x, y] = id < full.user.id ? [id, full.user.id] : [full.user.id, id];
        (h.store as any).sql.exec(
          "INSERT INTO friendships (user_a, user_b, created_at) VALUES (?, ?, 1)",
          x,
          y,
        );
      }
    });
    await req(other, full.user.username);
    const rq = (await graph(full)).incoming[0];
    const r = await post(`/v1/friends/requests/${rq.id}/accept`, {}, full.token);
    expect(r.status).toBe(409);
    expect(((await r.json()) as any).error.code).toBe("limit_reached");
    // a mutual request is an accept too
    const r2 = await req(full, other.user.username);
    expect(r2.status).toBe(409);
    expect(((await r2.json()) as any).error.code).toBe("limit_reached");
    expect((await graph(other)).friends).toEqual([]);
  });
});

describe("blocks", () => {
  it("removes ties, silences requests and reverses on unblock", async () => {
    const [a, b, c] = [await signup(), await signup(), await signup()];
    await befriend(a, b);
    await put(`/v1/visibility/${b.user.id}`, { level: "status" }, a.token);
    await put(`/v1/visibility/${a.user.id}`, { level: "hidden" }, b.token);
    await req(c, a.user.username); // pending c -> a

    await post("/v1/blocks", { userId: c.user.id }, a.token); // drops c's pending request
    expect((await graph(a)).incoming).toEqual([]);
    expect((await graph(a)).blocks).toEqual([c.user]);
    expect(await (await req(c, a.user.username)).json()).toEqual({ status: "sent" }); // silent
    expect((await graph(a)).incoming).toEqual([]);
    // The blocked sender sees an ordinary pending request, so nothing reveals the block.
    expect((await graph(c)).outgoing.map((r: any) => r.user.id)).toEqual([a.user.id]);
    const blocked = await req(a, c.user.username);
    expect(blocked.status).toBe(409);
    expect(((await blocked.json()) as any).error.code).toBe("blocked_by_you");

    // blocking a friend removes friendship, requests both ways and visibility rows both ways
    await post("/v1/blocks", { userId: b.user.id }, a.token);
    expect((await graph(a)).friends).toEqual([]);
    expect((await graph(b)).friends).toEqual([]);
    const rows = await runInDurableObject(hub(), (h: Hub) => {
      const sql = (h.store as any).sql as SqlStorage;
      return sql
        .exec(
          "SELECT COUNT(*) AS n FROM visibility WHERE owner_id IN (?, ?) AND viewer_id IN (?, ?)",
          a.user.id,
          b.user.id,
          a.user.id,
          b.user.id,
        )
        .one().n;
    });
    expect(rows).toBe(0);
    await post("/v1/blocks", { userId: b.user.id }, a.token); // idempotent
    expect((await graph(a)).blocks.map((u: any) => u.id).sort()).toEqual(
      [b.user.id, c.user.id].sort(),
    );

    await del(`/v1/blocks/${c.user.id}`, {}, a.token);
    await del(`/v1/blocks/${b.user.id}`, {}, a.token);
    expect((await graph(a)).blocks).toEqual([]);
    expect(await (await req(c, a.user.username)).json()).toEqual({ status: "sent" });
    expect((await graph(a)).incoming.map((r: any) => r.user.id)).toEqual([c.user.id]);
  });

  it("keeps a silent block invisible to the sender and inert for the blocker", async () => {
    const [a, c] = [await signup(), await signup()];
    await post("/v1/blocks", { userId: c.user.id }, a.token);
    const { calls } = await recordHooks(() => req(c, a.user.username));
    expect(calls).toEqual([["graph", [c.user.id]]]); // the blocker is not notified
    expect((await graph(c)).outgoing).toHaveLength(1);
    expect((await graph(a)).incoming).toEqual([]);
    const id = (await graph(c)).outgoing[0].id;
    expect((await post(`/v1/friends/requests/${id}/accept`, {}, a.token)).status).toBe(404);
    // asking again changes nothing, and the pending row never turns into a friendship
    expect(await (await req(c, a.user.username)).json()).toEqual({ status: "sent" });
    expect((await graph(c)).outgoing).toHaveLength(1);
    // unblocking drops the leftover so it cannot pop up in the blocker's inbox
    await del(`/v1/blocks/${c.user.id}`, {}, a.token);
    expect((await graph(a)).incoming).toEqual([]);
    expect((await graph(c)).outgoing).toEqual([]);
  });

  it("validates the target", async () => {
    const a = await signup();
    expect((await post("/v1/blocks", { userId: a.user.id }, a.token)).status).toBe(400);
    expect((await post("/v1/blocks", { userId: "NOSUCHUSER" }, a.token)).status).toBe(404);
    expect((await post("/v1/blocks", {}, a.token)).status).toBe(400);
  });
});

describe("unfriending resets visibility", () => {
  const rows = (a: SignedUp, b: SignedUp) =>
    runInDurableObject(hub(), (h: Hub) =>
      ((h.store as any).sql as SqlStorage)
        .exec(
          "SELECT COUNT(*) AS n FROM visibility WHERE owner_id IN (?, ?) AND viewer_id IN (?, ?)",
          a.user.id, b.user.id, a.user.id, b.user.id,
        )
        .one().n,
    );

  it("deletes both rows, so a re-added friend gets the current default", async () => {
    const [a, b] = [await signup(), await signup()];
    await befriend(a, b);
    expect(await rows(a, b)).toBe(2);
    expect((await del(`/v1/friends/${b.user.id}`, undefined, a.token)).status).toBe(200);
    expect(await rows(a, b)).toBe(0);
    await put("/v1/settings", { defaultVisibility: "status" }, a.token);
    await befriend(a, b);
    expect((await graph(a)).visibility).toEqual({ [b.user.id]: "status" });
  });
});

describe("visibility", () => {
  it("is set per friend and only for people the user can see", async () => {
    const [a, b, c] = [await signup(), await signup(), await signup()];
    await befriend(a, b);
    expect((await put(`/v1/visibility/${b.user.id}`, { level: "status" }, a.token)).status).toBe(200);
    expect((await graph(a)).visibility).toEqual({ [b.user.id]: "status" });
    expect((await graph(b)).visibility).toEqual({ [a.user.id]: "full" }); // fixed at the default when the friendship formed
    expect((await put(`/v1/visibility/${b.user.id}`, { level: "nope" }, a.token)).status).toBe(400);
    expect((await put(`/v1/visibility/${c.user.id}`, { level: "full" }, a.token)).status).toBe(404);
    await put(`/v1/visibility/${b.user.id}`, { level: "full" }, a.token);
    expect((await graph(a)).visibility).toEqual({ [b.user.id]: "full" });
  });
});

describe("settings", () => {
  it("updates invisible, default visibility and display name", async () => {
    const a = await signup();
    expect((await graph(a)).settings).toEqual({ invisible: false, defaultVisibility: "full" });
    const s = (await (
      await put(
        "/v1/settings",
        { invisible: true, defaultVisibility: "status", displayName: "  Ra\u0007hul " },
        a.token,
      )
    ).json()) as any;
    expect(s.settings).toEqual({ invisible: true, defaultVisibility: "status" });
    expect(s.me).toEqual({ ...a.user, displayName: "Rahul" });
    expect((await graph(a)).me.displayName).toBe("Rahul");
    expect((await put("/v1/settings", { displayName: "x".repeat(33) }, a.token)).status).toBe(400);
    expect((await put("/v1/settings", { displayName: "  " }, a.token)).status).toBe(400);
    expect((await put("/v1/settings", { defaultVisibility: "hidden" }, a.token)).status).toBe(400);
    expect((await put("/v1/settings", { invisible: "yes" }, a.token)).status).toBe(400);
  });

  it("stamps invisible_since when turned on, keeps it while on, clears it when off", async () => {
    const a = await signup();
    const since = () =>
      runInDurableObject(
        hub(),
        (h: Hub) => h.store.userById(a.user.id)!.invisible_since,
      );
    expect(await since()).toBeNull();
    await put("/v1/settings", { invisible: true }, a.token);
    const first = await since();
    expect(first).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 5));
    await put("/v1/settings", { invisible: true }, a.token);
    expect(await since()).toBe(first);
    await put("/v1/settings", { invisible: false }, a.token);
    expect(await since()).toBeNull();
  });
});

describe("hub hooks", () => {
  it("calls the hooks the plan lists after each write", async () => {
    const [a, b, c] = [await signup(), await signup(), await signup()];
    const ids = (...u: SignedUp[]) => u.map((x) => x.user.id).sort();

    let { calls } = await recordHooks(() => req(a, b.user.username));
    expect(calls).toEqual([["graph", ids(a, b)]]);

    ({ calls } = await recordHooks(() => req(b, a.user.username))); // auto-accept
    expect(calls).toEqual([["graph", ids(a, b)]]);

    ({ calls } = await recordHooks(() => put(`/v1/visibility/${b.user.id}`, { level: "status" }, a.token)));
    expect(calls).toEqual([
      ["presence", a.user.id, b.user.id],
      ["graph", [a.user.id]],
    ]);

    ({ calls } = await recordHooks(() => put("/v1/settings", { invisible: true }, a.token)));
    expect(calls).toEqual([
      ["presence", a.user.id, undefined],
      ["graph", [a.user.id]],
    ]);

    ({ calls } = await recordHooks(() => put("/v1/settings", { displayName: "Alpha" }, a.token)));
    expect(calls).toEqual([["graph", ids(a, b)]]);

    ({ calls } = await recordHooks(() => post("/v1/blocks", { userId: b.user.id }, a.token)));
    expect(calls).toEqual([["graph", ids(a, b)]]);

    ({ calls } = await recordHooks(() => del(`/v1/blocks/${b.user.id}`, {}, a.token)));
    expect(calls).toEqual([["graph", ids(a, b)]]);

    await befriend(a, c);
    ({ calls } = await recordHooks(() => del(`/v1/friends/${c.user.id}`, {}, a.token)));
    expect(calls).toEqual([["graph", ids(a, c)]]);

    await req(c, a.user.username);
    const rq = (await graph(a)).incoming[0];
    ({ calls } = await recordHooks(() => post(`/v1/friends/requests/${rq.id}/decline`, {}, a.token)));
    expect(calls).toEqual([["graph", ids(a, c)]]);
  });

  it("notifies former friends and request partners when an account is deleted", async () => {
    const [a, b, c] = [await signup(), await signup(), await signup()];
    await befriend(a, b);
    await req(c, a.user.username);
    const { calls } = await recordHooks(() =>
      del("/v1/me", { passwordHash: a.passwordHash }, a.token),
    );
    expect(calls).toEqual([["graph", ids(b, c)]]);
    function ids(...u: SignedUp[]) {
      return u.map((x) => x.user.id).sort();
    }
  });
});

describe("account deletion cascade", () => {
  it("leaves no row that mentions the deleted user", async () => {
    const [a, b, c] = [await signup(), await signup(), await signup()];
    await befriend(a, b);
    await put(`/v1/visibility/${b.user.id}`, { level: "hidden" }, a.token);
    await put(`/v1/visibility/${a.user.id}`, { level: "status" }, b.token);
    await req(b, c.user.username); // pending b -> c
    await req(c, a.user.username); // unrelated, must survive
    await post("/v1/blocks", { userId: b.user.id }, c.token); // also drops b -> c
    await post("/v1/blocks", { userId: b.user.id }, a.token);
    await befriend(c, a);

    expect((await del("/v1/me", { passwordHash: b.passwordHash }, b.token)).status).toBe(200);
    expect((await graph(c)).blocks).toEqual([]);
    expect((await graph(a)).blocks).toEqual([]);
    expect((await graph(a)).friends.map((f: any) => f.id)).toEqual([c.user.id]);
    const count = await runInDurableObject(hub(), (h: Hub) => {
      const sql = (h.store as any).sql as SqlStorage;
      const id = b.user.id;
      const q = (t: string, where: string) =>
        sql.exec(`SELECT COUNT(*) AS n FROM ${t} WHERE ${where}`, id, id).one().n as number;
      return [
        q("friendships", "user_a = ? OR user_b = ?"),
        q("friend_requests", "from_id = ? OR to_id = ?"),
        q("blocks", "blocker_id = ? OR blocked_id = ?"),
        q("visibility", "owner_id = ? OR viewer_id = ?"),
        sql.exec("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?", id).one().n as number,
      ];
    });
    expect(count).toEqual([0, 0, 0, 0, 0]);
  });
});

describe("default visibility", () => {
  it("only applies to people added after the change", async () => {
    const [a, b, c] = [await signup(), await signup(), await signup()];
    await put("/v1/settings", { defaultVisibility: "status" }, a.token);
    await befriend(a, b); // added while the default is "status"
    await put("/v1/settings", { defaultVisibility: "full" }, a.token);
    await befriend(a, c); // added while the default is "full"
    const g = await graph(a);
    expect(g.visibility[b.user.id]).toBe("status");
    expect(g.visibility[c.user.id]).toBe("full");
    await runInDurableObject(hub(), (h: Hub) => {
      expect(h.graph.level(a.user.id, b.user.id)).toBe("status");
      expect(h.graph.level(a.user.id, c.user.id)).toBe("full");
    });
  });

  it("a level chosen for a person does not survive unfriending", async () => {
    const [a, b] = [await signup(), await signup()];
    await befriend(a, b);
    await put(`/v1/visibility/${b.user.id}`, { level: "hidden" }, a.token);
    await del(`/v1/friends/${b.user.id}`, {}, a.token);
    await befriend(a, b);
    expect((await graph(a)).visibility[b.user.id]).toBe("full"); // the current default
  });
});

describe("ViewerGraph", () => {
  it("derives people and levels and caches until invalidated", async () => {
    const [a, b] = [await signup(), await signup()];
    await befriend(a, b);
    await runInDurableObject(hub(), (h: Hub) => {
      const g = h.graph;
      expect([...g.peopleOf(a.user.id)]).toEqual([b.user.id]);
      expect(g.level(a.user.id, b.user.id)).toBe("full");
      // the fallback to the owner's default still covers a friend with no explicit row
      (h.store as any).sql.exec("DELETE FROM visibility WHERE owner_id = ?", a.user.id);
      g.invalidate();
      expect(g.level(a.user.id, b.user.id)).toBe("full");
      // a raw write bypasses invalidate(), so the cached value must survive...
      (h.store as any).sql.exec(
        "UPDATE users SET default_visibility = 'status' WHERE id = ?",
        a.user.id,
      );
      expect(g.level(a.user.id, b.user.id)).toBe("full");
      // ...until it is invalidated
      g.invalidate();
      expect(g.level(a.user.id, b.user.id)).toBe("status");
      (h.store as any).sql.exec(
        "INSERT INTO visibility (owner_id, viewer_id, level) VALUES (?, ?, 'hidden')",
        a.user.id,
        b.user.id,
      );
      g.invalidate();
      expect(g.level(a.user.id, b.user.id)).toBe("hidden");
      (h.store as any).sql.exec(
        "INSERT INTO blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, 1)",
        b.user.id,
        a.user.id,
      );
      g.invalidate();
      expect([...g.peopleOf(a.user.id)]).toEqual([]);
      expect([...g.peopleOf(b.user.id)]).toEqual([]);
    });
  });
});
