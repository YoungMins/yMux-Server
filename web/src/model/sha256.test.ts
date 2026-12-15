import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { b64uEncode } from "../protocol/encoding";
import { HASH_SLICE_BYTES, Sha256, hashSliceable } from "./sha256";

const ref = (b: Uint8Array): string => b64uEncode(new Uint8Array(createHash("sha256").update(b).digest()));
const bytes = (n: number): Uint8Array => new Uint8Array(randomBytes(n));

describe("incremental SHA-256", () => {
  it("equals the reference for the edge sizes (0, 1, 55, 56, 63, 64, 65, 119, 120, 128, 4 MiB + 1)", () => {
    for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 128, 1000, 4 * 1024 * 1024 + 1]) {
      const b = bytes(n);
      expect(b64uEncode(new Sha256().update(b).digest()), String(n)).toBe(ref(b));
    }
  });
  it("is independent of how the input is cut", () => {
    const b = bytes(5000);
    const h = new Sha256();
    for (let i = 0; i < b.length; i += 97) h.update(b.subarray(i, i + 97));
    expect(b64uEncode(h.digest())).toBe(ref(b));
  });
  it("matches WebCrypto", async () => {
    const b = bytes(70_000);
    const web = new Uint8Array(await crypto.subtle.digest("SHA-256", b as BufferSource));
    expect(new Sha256().update(b).digest()).toEqual(web);
  });
  it("hashSliceable reads the source in 4 MiB slices and never whole", async () => {
    const b = bytes(HASH_SLICE_BYTES + 1);
    const reads: number[] = [];
    const src = {
      size: b.length,
      slice: (s: number, e: number) => {
        reads.push(e - s);
        return { arrayBuffer: async () => b.slice(s, e).buffer as ArrayBuffer };
      },
    };
    expect(await hashSliceable(src)).toBe(ref(b));
    expect(reads).toEqual([HASH_SLICE_BYTES, 1]);
  });
  it("hashSliceable stops when cancelled", async () => {
    const src = { size: 10, slice: () => ({ arrayBuffer: async () => new ArrayBuffer(10) }) };
    expect(await hashSliceable(src, () => true)).toBeNull();
  });
});