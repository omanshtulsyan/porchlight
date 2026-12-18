import { describe, expect, it } from "vitest";
import { readJson } from "../src/util";
import { api } from "./helpers";

function chunked(total: number, chunk = 4096): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream({
    pull(c) {
      if (sent >= total) return c.close();
      const n = Math.min(chunk, total - sent);
      sent += n;
      c.enqueue(new Uint8Array(n).fill(0x20));
    },
  });
}

describe("request body limits", () => {
  it("the Worker rejects an oversized Content-Length with 413 before the Hub", async () => {
    const r = await api("/v1/signup", {
      method: "POST",
      headers: { "content-length": "100000000" },
      body: "{}",
    });
    expect(r.status).toBe(413);
  });

  it("readJson stops reading a chunked body that has no Content-Length once past the cap", async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled += 4096;
        c.enqueue(new Uint8Array(4096).fill(0x20));
        if (pulled > 10_000_000) c.close();
      },
    });
    const req = new Request("http://x.test/", { method: "POST", body, duplex: "half" } as RequestInit);
    await expect(readJson(req, 8192)).rejects.toMatchObject({ status: 413 });
    expect(pulled).toBeLessThan(100_000);
  });

  it("readJson still parses a normal body and counts bytes, not characters", async () => {
    const ok = new Request("http://x.test/", { method: "POST", body: JSON.stringify({ a: 1 }) });
    expect(await readJson(ok)).toEqual({ a: 1 });
    const multibyte = new Request("http://x.test/", {
      method: "POST",
      body: JSON.stringify({ a: "é".repeat(5000) }), // 10 KB in UTF-8, 5 K chars
    });
    await expect(readJson(multibyte, 8192)).rejects.toMatchObject({ status: 413 });
  });

  it("an oversized streamed body to a real route is refused", async () => {
    const r = await api("/v1/login", {
      method: "POST",
      body: chunked(50_000),
      duplex: "half",
    } as RequestInit);
    expect([400, 413]).toContain(r.status);
  });
});
