/**
 * Ambient types for `node:crypto` APIs the vendored inf512-v1 library uses that this repo's
 * @types/node@22 does not declare yet (argon2Sync shipped in Node 24; the runtime here is 26).
 * Remove when @types/node covers it. This file patches only types — no runtime code.
 */
import "node:crypto";

declare module "node:crypto" {
  interface Argon2Options {
    message?: Uint8Array;
    nonce?: Uint8Array;
    parallelism?: number;
    tagLength?: number;
    memory?: number;
    passes?: number;
  }
  function argon2Sync(algorithm: "argon2id" | "argon2i" | "argon2d", options: Argon2Options): Buffer;
}
