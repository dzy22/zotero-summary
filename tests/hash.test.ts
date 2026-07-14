import { describe, expect, it } from "vite-plus/test";
import { canonicalize, revision, sha256 } from "../src/hash.js";

describe("canonical hashing", () => {
  it("matches SHA-256 and stable object ordering", () => {
    expect(sha256("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(canonicalize({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
    expect(revision({ a: 1, b: 2 })).toBe(revision({ b: 2, a: 1 }));
  });
});
