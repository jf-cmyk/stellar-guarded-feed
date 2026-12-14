// Creates the demo's stock faucet: an account without any rights that holds tokenized
// shares for the live demo to hand to borrowers, and lends the pool the USDC they borrow.
// Writes its key to .env; it is never printed. Run it again to add another 3,000 USDC.
//
//   node scripts/faucet.mjs      (after scripts/setup.mjs)
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";

const root = new URL("../", import.meta.url);
const NETWORK = "testnet";
const admin = process.env.ADMIN_IDENTITY ?? "guarded-feed-testnet";
const faucet = process.env.FAUCET_IDENTITY ?? "guarded-feed-faucet";
const stellar = (...args) =>
  execFileSync("stellar", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();

const deployment = JSON.parse(readFileSync(new URL(`deployments/${process.env.DEPLOYMENT ?? "testnet"}.json`, root), "utf8"));
try {
  stellar("keys", "address", faucet);
} catch {
  stellar("keys", "generate", faucet, "--network", NETWORK, "--fund");
}
const address = stellar("keys", "address", faucet);
for (const [symbol, token] of Object.entries(deployment.tokens)) {
  try {
    stellar("tx", "new", "change-trust", "--line", `${symbol}x:${deployment.admin}`, "--source", faucet, "--network", NETWORK);
  } catch {
    // It has the trustline already.
  }
  // 10,000 shares each, with 7 decimals: enough for every visitor of the demo.
  stellar("contract", "invoke", "--id", token, "--source", admin, "--network", NETWORK, "--send=yes", "--",
    "transfer", "--from", deployment.admin, "--to", address, "--amount", "100000000000");
  console.log(`faucet holds ${symbol}x`);
}
// USDC for the demo's borrowers: bought with the faucet account's testnet XLM, lent to the pool.
if (deployment.blend) {
  const usdc = "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
  const amount = "30000000000"; // 3,000 USDC
  try {
    stellar("tx", "new", "change-trust", "--line", usdc, "--source", faucet, "--network", NETWORK);
  } catch {
    // It has the trustline already.
  }
  stellar("tx", "new", "path-payment-strict-receive", "--send-asset", "native", "--send-max", "20000000000",
    "--destination", address, "--dest-asset", usdc, "--dest-amount", amount, "--source", faucet, "--network", NETWORK);
  stellar("contract", "invoke", "--id", deployment.blend.pool, "--source", faucet, "--network", NETWORK, "--send=yes", "--",
    "submit", "--from", address, "--spender", address, "--to", address,
    "--requests", JSON.stringify([{ request_type: 0, address: deployment.payToken, amount }]));
  console.log("faucet lent the pool 3,000 USDC");
}
const env = new URL(".env", root);
if (!readFileSync(env, "utf8").includes("DEMO_FAUCET_SECRET=")) {
  appendFileSync(env, `DEMO_FAUCET_SECRET=${stellar("keys", "secret", faucet)}\n`);
}
console.log(`stock faucet: ${address}`);
