import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { prehash } from "../lib.mjs";

const vectors = JSON.parse(
  readFileSync(new URL("../../../protocol/fixtures/argon2.json", import.meta.url), "utf8"),
);

test("prehash matches every canonical vector", async () => {
  for (const v of vectors) {
    assert.equal(await prehash(v.username, v.password), v.hashB64, v.username);
  }
});

test("username is case-insensitive in the salt", () => {
  assert.equal(vectors[0].hashB64, vectors[1].hashB64);
});

test("each hash decodes to 32 bytes", () => {
  for (const v of vectors) assert.equal(Buffer.from(v.hashB64, "base64").length, 32);
});
