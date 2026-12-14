import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { test } from "node:test";
import { buildMessage, signMessage } from "./test-signer.mjs";

test("the message has the documented layout and its signatures verify", () => {
  const message = buildMessage({
    chainId: 3,
    consumerId: 7,
    publishTimeUs: 1_000_000,
    validForMs: 10_000,
    feeds: [{ feedId: 9, price: "-123456789", conf: "1000", sources: 5, feedAgeMs: 120 }],
  });
  // The fixed vector of the Blocksize message format, with format byte 2 for Stellar and
  // the test-signer flag set.
  const expected =
    "42535a4f" + "01" + "02" + "0100" + "03000000" + "07000000" +
    "40420f0000000000" + "40420f0000000000" + "10270000" + "01" + "000000" +
    "09000000" + "f8" + "00" + "0500" + "eb32a4f8ffffffff" + "e803000000000000" +
    "78000000" + "00000000";
  assert.equal(message.toString("hex"), expected);

  const seed = Buffer.alloc(32, 1);
  const [{ key, signature }] = signMessage(message, [seed]);
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(key, "hex")]);
  const publicKey = createPublicKey({ key: spki, format: "der", type: "spki" });
  assert.ok(verify(null, message, publicKey, Buffer.from(signature, "hex")));
  // The key ed25519-dalek derives from the same seed in the contract's tests.
  assert.equal(key, "8a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c");
  assert.throws(() => buildMessage({ chainId: 2, consumerId: 1, publishTimeUs: 1, feeds: [] }));
});
