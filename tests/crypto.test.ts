import { describe, expect, it } from "bun:test";
import { mkdir } from "node:fs/promises";
import { loadOrCreateIdentity, signPayload, verifyPayload } from "../src/crypto";
import { stableStringify } from "../src/utils";

const tempIdentityPath = "data/test-identity.json";

describe("stableStringify", () => {
  it("orders object keys consistently", () => {
    const valueA = { b: 1, a: 2 };
    const valueB = { a: 2, b: 1 };
    expect(stableStringify(valueA)).toBe(stableStringify(valueB));
  });
});

describe("crypto signing", () => {
  it("signs and verifies payloads", async () => {
    await mkdir("data", { recursive: true });
    const identity = await loadOrCreateIdentity(tempIdentityPath);
    const payload = { amount: 1, asset: "BTC" };
    const signature = await signPayload(identity, payload);
    const valid = await verifyPayload(identity.publicKeyDer, payload, signature);
    expect(valid).toBe(true);
  });
});
