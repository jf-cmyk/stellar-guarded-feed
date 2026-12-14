// Deploys a Blend v2 lending stack of our own on testnet, with the feed contract as the
// pool's oracle, and adds it to the deployment's file (DEPLOYMENT, default testnet).
//
// Nothing of Blend's is copied or built here: every contract is a new instance of the code
// Blend itself has installed on testnet, named by its hash. Blend's shared testnet stack
// cannot be used for a pool that lends, because a pool needs a backstop deposit that only
// Blend's own test tokens can fund; in a stack of our own we issue those tokens.
//
//   node scripts/blend.mjs      (after scripts/setup.mjs)
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const root = new URL("../", import.meta.url);
const NETWORK = "testnet";
const admin = process.env.ADMIN_IDENTITY ?? "guarded-feed-testnet";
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

const stellar = (...args) =>
  execFileSync("stellar", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
const invoke = (contract, ...call) =>
  stellar("contract", "invoke", "--id", contract, "--source", admin, "--network", NETWORK, "--send=yes", "--", ...call);
const json = (text) => JSON.parse(text);
const salt = () => randomBytes(32).toString("hex");
const deploy = (hash, salt, ...constructor) =>
  stellar("contract", "deploy", "--wasm-hash", hash, "--salt", salt, "--source", admin, "--network", NETWORK, ...constructor);
const addressOf = (salt) =>
  stellar("contract", "id", "wasm", "--salt", salt, "--source-account", admin, "--network", NETWORK);

const file = new URL(`deployments/${process.env.DEPLOYMENT ?? "testnet"}.json`, root);
const deployment = json(readFileSync(file, "utf8"));
const adminAddress = stellar("keys", "address", admin);

// The two tokens of the backstop, issued by the admin: stand-ins for BLND and its USDC.
const token = (code) => {
  const asset = `${code}:${adminAddress}`;
  try {
    return stellar("contract", "asset", "deploy", "--asset", asset, "--source", admin, "--network", NETWORK);
  } catch {
    return stellar("contract", "id", "asset", "--asset", asset, "--network", NETWORK);
  }
};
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
// A pool may lend once its backstop holds blnd^4 x usdc >= 1e25 in whole tokens: far more
// than the first shares. 1,000 times the first deposit: 1,000,000 BLND and 25,000 USDC.
const shares = 100n * UNIT * 1_000n;
invoke(comet, "join_pool", "--pool_amount_out", String(shares),
  "--max_amounts_in", JSON.stringify([String(1_100_000n * UNIT), String(27_500n * UNIT)]), "--user", adminAddress);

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

// The pool: its oracle is the feed contract, for good. Blend does not let a pool change it.
const pool = json(invoke(
  factory, "deploy", "--admin", adminAddress, "--name", "Guarded Feed RWA", "--salt", salt(),
  "--oracle", deployment.contract, "--backstop_take_rate", "1000000", "--max_positions", "4", "--min_collateral", "0",
));

// USDC to lend and borrow, tokenized stocks as collateral. Factors and the interest curve
// are those of Blend's own testnet pool; a stock counts for 75 % of its value.
const curve = { decimals: 7, max_util: 9500000, r_base: 5000, r_one: 300000, r_two: 1000000, r_three: 10000000, reactivity: 20, supply_cap: "170141183460469231731687303715884105727", enabled: true };
const reserves = [
  [deployment.payToken, { ...curve, c_factor: 9500000, l_factor: 9500000, util: 7000000 }],
  ...Object.values(deployment.tokens).map((stock) => [stock, { ...curve, c_factor: 7500000, l_factor: 7500000, util: 5000000 }]),
];
reserves.forEach(([asset, metadata], index) => {
  invoke(pool, "queue_set_reserve", "--asset", asset, "--metadata", JSON.stringify({ ...metadata, index }));
  invoke(pool, "set_reserve", "--asset", asset);
});

// The backstop deposit that lets the pool lend, then the pool is opened.
invoke(backstop, "deposit", "--from", adminAddress, "--pool_address", pool, "--amount", String(shares));
invoke(pool, "set_status", "--pool_status", "0");
const { status } = json(invoke(pool, "get_config"));
if (status !== 0) throw new Error(`the pool is in status ${status}, not active`);

deployment.blend = { pool, backstop, poolFactory: factory, emitter, comet, blnd, backstopUsdc, codeHashes: HASH };
writeFileSync(file, JSON.stringify(deployment, null, 2) + "\n");
console.log(`pool ${pool} is active: https://stellar.expert/explorer/testnet/contract/${pool}`);
