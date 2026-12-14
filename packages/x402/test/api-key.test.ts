import { describe, expect, it } from "vitest";
import { isKnownKey, keyDigest } from "../src/api-key.js";

describe("keyDigest", () => {
  it("is the SHA-256 of the key's UTF-8 bytes", () => {
    expect(keyDigest("abc").toString("hex")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});

describe("isKnownKey", () => {
  const configured = ["first-key", "second-key"].map(keyDigest);

  it("knows each configured key", () => {
    expect(isKnownKey("first-key", configured)).toBe(true);
    expect(isKnownKey("second-key", configured)).toBe(true);
  });

  it("refuses another key, a prefix, an extension, and the empty string", () => {
    for (const presented of ["third-key", "first-ke", "first-key2", ""]) expect(isKnownKey(presented, configured)).toBe(false);
  });

  it("refuses every key when none is configured", () => {
    expect(isKnownKey("first-key", [])).toBe(false);
  });
});
