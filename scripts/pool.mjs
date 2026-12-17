// Opens a Blend pool in a lending stack that blend.mjs deployed.
import { randomBytes } from "node:crypto";
import { admin, invoke, stellar } from "./cli.mjs";

const UNIT = 10_000_000n; // every token here has 7 decimals
// A pool may lend once its backstop holds blnd^4 x usdc >= 1e25 in whole tokens: far more
// than the first shares. 1,000 times the first deposit: 1,000,000 BLND and 25,000 USDC.
const SHARES = 100n * UNIT * 1_000n;
// Factors and the interest curve are those of Blend's own testnet pool; a stock counts for
// 75 % of its value.
const CURVE = { decimals: 7, max_util: 9500000, r_base: 5000, r_one: 300000, r_two: 1000000, r_three: 10000000, reactivity: 20, supply_cap: "170141183460469231731687303715884105727", enabled: true };

/** A pool that lends `payToken` against `stocks` and asks `oracle` for every price, for
 * good: Blend does not let a pool change its oracle. */
export function openPool({ comet, backstop, poolFactory }, { name, oracle, payToken, stocks }) {
  const adminAddress = stellar("keys", "address", admin);
  const pool = JSON.parse(invoke(
    poolFactory, "deploy", "--admin", adminAddress, "--name", name, "--salt", randomBytes(32).toString("hex"),
    "--oracle", oracle, "--backstop_take_rate", "1000000", "--max_positions", "4", "--min_collateral", "0",
  ));
  const reserves = [
    [payToken, { ...CURVE, c_factor: 9500000, l_factor: 9500000, util: 7000000 }],
    ...stocks.map((stock) => [stock, { ...CURVE, c_factor: 7500000, l_factor: 7500000, util: 5000000 }]),
  ];
  reserves.forEach(([asset, metadata], index) => {
    invoke(pool, "queue_set_reserve", "--asset", asset, "--metadata", JSON.stringify({ ...metadata, index }));
    invoke(pool, "set_reserve", "--asset", asset);
  });
  // The backstop deposit that lets the pool lend, then the pool is opened.
  invoke(comet, "join_pool", "--pool_amount_out", String(SHARES),
    "--max_amounts_in", JSON.stringify([String(1_100_000n * UNIT), String(27_500n * UNIT)]), "--user", adminAddress);
  invoke(backstop, "deposit", "--from", adminAddress, "--pool_address", pool, "--amount", String(SHARES));
  invoke(pool, "set_status", "--pool_status", "0");
  const { status } = JSON.parse(invoke(pool, "get_config"));
  if (status !== 0) throw new Error(`the pool is in status ${status}, not active`);
  return pool;
}
