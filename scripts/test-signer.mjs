// A stand-in for the Blocksize signers, for tests and local runs: it writes the same signed
// message (see contracts/guarded-feed/src/lib.rs) and signs it with throwaway keys. It
// checks nothing about the prices it is given, which is the whole job of the real signers.
//
//   node scripts/test-signer.mjs keygen          three keys into .env, if it has none
//   node scripts/test-signer.mjs keys            the public keys
//   node scripts/test-signer.mjs sign '<json>'   {"chainId":2,"consumerId":40,"feeds":[{"feedId":1,"price":"6500050000000"}]}
import { createPrivateKey, createPublicKey, randomBytes, sign as edSign } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ENV_FILE = new URL("../.env", import.meta.url);
const SEEDS = "TEST_SIGNER_SEEDS";
const PKCS8_ED25519 = Buffer.from("302e020100300506032b657004220420", "hex");

const privateKey = (seed) =>
  createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, seed]), format: "der", type: "pkcs8" });
const publicKey = (seed) =>
  createPublicKey(privateKey(seed)).export({ format: "der", type: "spki" }).subarray(-32);

/** The message bytes. Prices are integers with `exponent` decimals (default -8). */
export function buildMessage({ chainId, consumerId, publishTimeUs, validForMs = 30_000, feeds }) {
  if (feeds.length < 1 || feeds.length > 30) throw new Error("a message holds 1 to 30 feeds");
  const m = Buffer.alloc(40 + 32 * feeds.length);
  m.write("BSZO");
  m.writeUInt8(1, 4); // version
  m.writeUInt8(2, 5); // format: Stellar
  m.writeUInt16LE(1, 6); // flags: test signer
  m.writeUInt32LE(chainId, 8);
  m.writeUInt32LE(consumerId, 12);
  m.writeBigUInt64LE(BigInt(publishTimeUs), 16); // sequence
  m.writeBigInt64LE(BigInt(publishTimeUs), 24);
  m.writeUInt32LE(validForMs, 32);
  m.writeUInt8(feeds.length, 36);
  feeds.forEach((f, i) => {
    const at = 40 + 32 * i;
    const price = BigInt(f.price);
    m.writeUInt32LE(f.feedId, at);
    m.writeInt8(f.exponent ?? -8, at + 4);
    m.writeUInt8(f.status ?? 0, at + 5);
    m.writeUInt16LE(f.sources ?? 5, at + 6);
    m.writeBigInt64LE(price, at + 8);
    m.writeBigUInt64LE(BigInt(f.conf ?? price / 10_000n), at + 16);
    m.writeUInt32LE(f.feedAgeMs ?? 0, at + 24);
  });
  return m;
}

/** Signatures in the shape the contract's `update` takes. */
export function signMessage(message, seeds) {
  return seeds.map((seed) => ({
    key: publicKey(seed).toString("hex"),
    signature: edSign(null, message, privateKey(seed)).toString("hex"),
  }));
}

/** The throwaway seeds from .env. They are never printed. */
export function loadSeeds() {
  const line = existsSync(ENV_FILE)
    ? readFileSync(ENV_FILE, "utf8").split("\n").find((l) => l.startsWith(`${SEEDS}=`))
    : undefined;
  const seeds = process.env[SEEDS] ?? line?.slice(SEEDS.length + 1);
  if (!seeds) throw new Error("no test signer keys: run `node scripts/test-signer.mjs keygen`");
  return seeds.trim().split(",").map((hex) => Buffer.from(hex, "hex"));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, argument] = process.argv.slice(2);
  if (command === "keygen") {
    try {
      loadSeeds();
    } catch {
      const seeds = [0, 1, 2].map(() => randomBytes(32).toString("hex"));
      appendFileSync(ENV_FILE, `${SEEDS}=${seeds.join(",")}\n`, { mode: 0o600 });
    }
    console.log(JSON.stringify(loadSeeds().map((s) => publicKey(s).toString("hex"))));
  } else if (command === "keys") {
    console.log(JSON.stringify(loadSeeds().map((s) => publicKey(s).toString("hex"))));
  } else if (command === "sign") {
    const request = JSON.parse(argument);
    const message = buildMessage({ publishTimeUs: Date.now() * 1000, ...request });
    const signatures = signMessage(message, loadSeeds().slice(0, request.signers ?? 2));
    console.log(JSON.stringify({ message: message.toString("hex"), signatures }));
  } else {
    console.error("usage: test-signer.mjs keygen | keys | sign '<json>'");
    process.exit(1);
  }
}
