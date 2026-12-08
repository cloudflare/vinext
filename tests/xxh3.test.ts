// Expected values come from LLVM's `llvm::xxh3_64bits` (a port of the reference
// XXH3_64bits), the same algorithm as the `xxhash-rust` Xxh3Default Turbopack
// hashes with (turbopack/crates/turbo-tasks-hash/src/xxh3_hash64.rs).
import { describe, expect, it } from "vite-plus/test";
import { turbopackStringHashHex, xxh3Hash64 } from "../packages/vinext/src/utils/xxh3.js";

function pattern(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) bytes[i] = (i * 31 + 7) & 255;
  return bytes;
}

describe("xxh3Hash64", () => {
  // One length per code path: empty, 1-3, 4-8, 9-16, 17-128, 129-240, and the
  // long path with a partial block and with more than one full block.
  it.each([
    [0, "2d06800538d394c2"],
    [3, "15f7093b173d005c"],
    [8, "dec6a9a43575982e"],
    [16, "7e484c18d74895d0"],
    [100, "8c97158042fbf926"],
    [200, "12fdb864685f344d"],
    [1500, "486b334c5917c521"],
    [2049, "5045460f5d85c275"],
  ])("hashes %i bytes like the reference XXH3_64bits", (length, expected) => {
    expect(xxh3Hash64(pattern(length)).toString(16).padStart(16, "0")).toBe(expected);
  });
});

describe("turbopackStringHashHex", () => {
  // Turbopack's DeterministicHash for a string prefixes its UTF-8 length as a
  // little-endian u64.
  it("matches Turbopack's encode_hex(hash_xxh3_hash64(str))", () => {
    expect(turbopackStringHashHex("a")).toBe("c77724758a6ec4d1");
    expect(turbopackStringHashHex("offline-mode")).toBe("a5d50a2452f64776");
    expect(turbopackStringHashHex("offline/mode")).toBe("d018e1151e9a8ee2");
  });
});
