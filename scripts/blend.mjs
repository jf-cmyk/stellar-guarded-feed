// Deploys a Blend v2 lending stack of our own on testnet, with the feed contract as the
// pool's oracle, and adds it to the deployment's file (DEPLOYMENT, default testnet).
//
// Nothing of Blend's is copied or built here: every contract is a new instance of the code
// Blend itself has installed on testnet, named by its hash. Blend's shared testnet stack
// cannot be used for a pool that lends, because a pool needs a backstop deposit that only
// Blend's own test tokens can fund; in a stack of our own we issue those tokens.
//
//   node scripts/blend.mjs      (after scripts/setup.mjs)
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { admin, file, invoke, NETWORK, stellar, token } from "./cli.mjs";
import { openPool } from "./pool.mjs";

// The code of Blend's testnet deployment (pool factory CDV6RX4C…, backstop CBDVWXT4…,
// emitter CC3WJVJI…, pool CCEBVDYM…): sha256 of what `stellar contract fetch` returns.
const HASH = {
  pool: "a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e",
  factory: "31328050548831f63d2b72e37bcfd0bb7371b7907135755dbe09ed434d755ca9",
  backstop: "c1f4502a757e25c611f5a159bc1ab0eef64085adac6c68123dca66e87faffbc2",
  emitter: "438a5528cff17ede6fe515f095c43c5f15727af17d006971485e52462e7e7b89",
};
// Blend's comet factory on testnet: it only creates the 80/20 pool whose shares back a pool.
const COMET_FACTORY = "CDX2TKELFKHP2MWISDCXWWZ73CL7F57GHYRJAWJWNOTLNJNNM7XLT4JY";
const UNIT = 10_000_000n; // every token here has 7 decimals

const json = (text) => JSON.parse(text);
const salt = () => randomBytes(32).toString("hex");
const deploy = (hash, salt, ...constructor) =>
  stellar("contract", "deploy", "--wasm-hash", hash, "--salt", salt, "--source", admin, "--network", NETWORK, ...constructor);
const addressOf = (salt) =>
  stellar("contract", "id", "wasm", "--salt", salt, "--source-account", admin, "--network", NETWORK);

const deployment = json(readFileSync(file, "utf8"));
const adminAddress = stellar("keys", "address", admin);

// The two tokens of the backstop, issued by the admin: stand-ins for BLND and its USDC.
const blnd = token("GFBLND");
const backstopUsdc = token("GFUSDC");

// 80 % BLND, 20 % USDC, as on mainnet. The admin gets all shares.
const comet = json(invoke(
  COMET_FACTORY, "new_c_pool", "--salt", salt(), "--controller", adminAddress,
  "--tokens", JSON.stringify([blnd, backstopUsdc]),
  "--weights", JSON.stringify([String(8n * UNIT / 10n), String(2n * UNIT / 10n)]),
  "--balances", JSON.stringify([String(1_000n * UNIT), String(25n * UNIT)]),
  "--swap_fee", String(3n * UNIT / 1000n),
));

// Backstop and pool factory name each other, so their addresses are worked out first.
const [backstopSalt, factorySalt] = [salt(), salt()];
const factoryAddress = addressOf(factorySalt);
const emitter = deploy(HASH.emitter, salt());
const backstop = deploy(HASH.backstop, backstopSalt, "--",
  "--backstop_token", comet, "--emitter", emitter, "--blnd_token", blnd, "--usdc_token", backstopUsdc,
  "--pool_factory", factoryAddress, "--drop_list", "[]");
const factory = deploy(HASH.factory, factorySalt, "--",
  "--pool_init_meta", JSON.stringify({ backstop, blnd_id: blnd, pool_hash: HASH.pool }));
if (factory !== factoryAddress) throw new Error(`pool factory is at ${factory}, expected ${factoryAddress}`);
invoke(emitter, "initialize", "--blnd_token", blnd, "--backstop", backstop, "--backstop_token", comet);

const stack = { backstop, poolFactory: factory, emitter, comet, blnd, backstopUsdc, codeHashes: HASH };
const pool = openPool(stack, { name: "Guarded Feed RWA", oracle: deployment.contract, payToken: deployment.payToken, stocks: Object.values(deployment.tokens) });
deployment.blend = { pool, ...stack };
writeFileSync(file, JSON.stringify(deployment, null, 2) + "\n");
console.log(`pool ${pool} is active: https://stellar.expert/explorer/testnet/contract/${pool}`);
