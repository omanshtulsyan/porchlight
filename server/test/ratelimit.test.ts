import { describe, expect, it } from "vitest";
import { RateLimiter } from "../src/ratelimit";

describe("RateLimiter", () => {
  it("allows up to the limit within the window, then recovers", () => {
    const r = new RateLimiter(2, 1000);
    expect(r.allow("k", 0)).toBe(true);
    expect(r.allow("k", 1)).toBe(true);
    expect(r.allow("k", 2)).toBe(false);
    expect(r.allow("k", 1001)).toBe(true);
  });

  it("keeps keys independent", () => {
    const r = new RateLimiter(1, 1000);
    expect(r.allow("a", 0)).toBe(true);
    expect(r.allow("b", 0)).toBe(true);
    expect(r.allow("a", 1)).toBe(false);
  });

  it("peek does not record a hit", () => {
    const r = new RateLimiter(1, 1000);
    expect(r.peek("k", 0)).toBe(true);
    expect(r.peek("k", 0)).toBe(true);
    expect(r.allow("k", 0)).toBe(true);
    expect(r.peek("k", 1)).toBe(false);
  });
});
