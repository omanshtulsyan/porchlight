import { argon2id } from "hash-wasm";

/** Client-side Argon2id prehash of the password; returns standard base64 of 32 bytes. */
export async function prehash(username, password) {
  const bytes = await argon2id({
    password,
    salt: "porchlight:v1:" + username.toLowerCase(),
    parallelism: 1,
    iterations: 3,
    memorySize: 65536,
    hashLength: 32,
    outputType: "binary",
  });
  return Buffer.from(bytes).toString("base64");
}
