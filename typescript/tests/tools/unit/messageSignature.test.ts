import { createPublicKey, verify } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { expect, spyOn, test } from "bun:test";
import { makeViewKey, signMessage, verifyMessage, ViewPair } from "../../../dist/xmr3";

const primary_address = "41ymqcG9VmeKTTEFRgFJBGchrPMCrHyQ62tngJirzYSDfkARBZtufVy3JinVRuveGgRNuiaF2M5fHKvgr4QVqkGw3Jd9vZ7";
const spend_key = "3427721e7e7707d6826050daaca646eae0b7af04611de230cc5e3a9eef053407";
const view_key = "25c6132e3dc85edbaed0047d608f323dab08b028f0fafeeffaf21e78ea0cd104";
const spend_public_key = "0966f18776621d6e57764dfe52fa57d57657b868afe68b0b511c937db0c96ae7";
const message = "Authorize €\n" + "0".repeat(130);
test("accepts the spend-scalar signature and rejects normal Noble seed signing for the Monero address", async () => {
  const signature = await signMessage({ primary_address, spend_key, message });
  expect(signature).toMatch(/^[0-9a-f]{128}$/);
  const publicKey = createPublicKey({
    key: Buffer.from("302a300506032b6570032100" + spend_public_key, "hex"),
    format: "der", type: "spki",
  });
  expect(verify(null, Buffer.from(message), publicKey, Buffer.from(signature, "hex"))).toBe(true);
  expect(await verifyMessage({ primary_address, message, signature })).toBe(true);
  const normal = ed25519.sign(Buffer.from(message), Buffer.from(spend_key, "hex"));
  const normalPublicKey = createPublicKey({
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), ed25519.getPublicKey(Buffer.from(spend_key, "hex"))]),
    format: "der", type: "spki",
  });
  expect(verify(null, Buffer.from(message), normalPublicKey, normal)).toBe(true);
  // a nonce shared with standard ed25519 over the same key bytes would leak the spend key.
  expect(signature.slice(0, 64)).not.toBe(Buffer.from(normal.subarray(0, 32)).toString("hex"));
  expect(verify(null, Buffer.from(message), publicKey, normal)).toBe(false);
  expect(await verifyMessage({ primary_address, message, signature: Buffer.from(normal).toString("hex") })).toBe(false);
  expect(await verifyMessage({ primary_address, message: message + "0", signature })).toBe(false);
  const wrong = await makeViewKey("02" + "00".repeat(31));
  expect(await verifyMessage({ primary_address: wrong.mainnet_primary, message, signature })).toBe(false);
});

test("rejects changed signature bytes, unrelated data and wrong lengths", async () => {
  const signature = await signMessage({ primary_address, spend_key, message });
  expect(await verifyMessage({ primary_address, message, signature })).toBe(true);
  for (let byte = 0; byte < 64; byte++) {
    const changed = Buffer.from(signature, "hex");
    changed[byte] ^= 1;
    expect(await verifyMessage({ primary_address, message, signature: changed.toString("hex") })).toBe(false);
  }
  for (const invalid of [signature.slice(2), signature + "00", Buffer.from(Array.from({ length: 64 }, (_, i) => i)).toString("hex")]) {
    expect(await verifyMessage({ primary_address, message, signature: invalid })).toBe(false);
  }
});

test("rejects a valid signature from another Monero wallet", async () => {
  const other_spend_key = "02" + "00".repeat(31);
  const other = await makeViewKey(other_spend_key);
  const signature = await signMessage({ primary_address: other.mainnet_primary, spend_key: other_spend_key, message });
  expect(await verifyMessage({ primary_address: other.mainnet_primary, message, signature })).toBe(true);
  expect(await verifyMessage({ primary_address, message, signature })).toBe(false);
});

test("signs with the spend scalar for the primary address", async () => {
  const signature = await signMessage({ primary_address, spend_key, message });
  expect(await signMessage({ primary_address, spend_key, message })).toBe(signature);
  // known answer: any change to how the nonce is made changes this value.
  expect(signature).toBe("63a513791a94cf93cc0ee4d41436720437a136926f1aeb1d508c1f5590a9762498e3c4106ca57d1a345de1eb35a8a627281a8738e2ad932e08fff40df1141d07");
  for (const wrong of [view_key, "", "ff".repeat(32), "00".repeat(32)]) {
    await expect(signMessage({ primary_address, spend_key: wrong, message })).rejects.toThrow();
  }
  // @ts-expect-error JavaScript callers can omit the message.
  await expect(signMessage({ primary_address, spend_key })).rejects.toThrow();
});

test("rejects other address types and invalid encodings", async () => {
  const signature = await signMessage({ primary_address, spend_key, message });
  const pair = await ViewPair.create(primary_address, view_key);
  for (const address of [primary_address.slice(1), pair.makeIntegratedAddress(1), pair.makeSubaddress(1)]) {
    expect(await verifyMessage({ primary_address: address, message, signature })).toBe(false);
    await expect(signMessage({ primary_address: address, spend_key, message })).rejects.toThrow();
  }
  for (const signature of ["", "00".repeat(64), "ff".repeat(64), "g".repeat(128)]) {
    expect(await verifyMessage({ primary_address, message, signature })).toBe(false);
  }
});

test("message signing and verification do not load WASM", async () => {
  const { WasmProcessor } = await import("../../../wallet-api/wasm-processing/wasmProcessor");
  const api = await import("../../../wallet-api/keypairs-seeds/keypairs");
  const wasm = spyOn(WasmProcessor, "init").mockRejectedValue(new Error("WASM is blocked"));
  try {
    const signature = await api.signMessage({ primary_address, spend_key, message });
    expect(await api.verifyMessage({ primary_address, message, signature })).toBe(true);
    expect(wasm).not.toHaveBeenCalled();
  } finally {
    wasm.mockRestore();
  }
});

test("signs primary addresses on all three networks and checks the address checksum", async () => {
  const pair = await makeViewKey(spend_key);
  for (const primary_address of [pair.mainnet_primary, pair.testnet_primary, pair.stagenet_primary]) {
    for (const message of ["", "Authorize €\n" + "0".repeat(130)]) {
      const signature = await signMessage({ primary_address, spend_key, message });
      expect(await verifyMessage({ primary_address, message, signature })).toBe(true);
      const wrong = primary_address.slice(0, -1) + (primary_address.endsWith("1") ? "2" : "1");
      expect(await verifyMessage({ primary_address: wrong, message, signature })).toBe(false);
      await expect(signMessage({ primary_address: wrong, spend_key, message })).rejects.toThrow();
    }
  }
});
