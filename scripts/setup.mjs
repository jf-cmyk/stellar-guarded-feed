// Deploys the feed contract to testnet and configures every feed of feeds.json, through the
// Stellar CLI. Writes what it created to deployments/<DEPLOYMENT>.json (default testnet).
//
//   node scripts/setup.mjs [--references]
//
// Environment (all optional):
//   ADMIN_IDENTITY      CLI identity that deploys and administers (default guarded-feed-testnet)
//   PUBLISHER_IDENTITY  CLI identity the publisher sends from (default guarded-feed-publisher)
//   SIGNER_KEYS         JSON list of the signers' public keys in hex; default: the test signer's
//   QUORUM              signatures a message needs (default 2 with the test signer, else 1)
//   PAY_TOKEN           SEP-41 token subscriptions are paid in (default: testnet USDC)
//   PERIOD_SECS, PERIOD_PRICE   one subscription period (default 600 s, 10 units with 7 decimals)
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const root = new URL("../", import.meta.url);
const NETWORK = "testnet";
const TESTNET_USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const TESTNET_USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const admin = process.env.ADMIN_IDENTITY ?? "guarded-feed-testnet";
const publisher = process.env.PUBLISHER_IDENTITY ?? "guarded-feed-publisher";
const withReferences = process.argv.includes("--references");

/** Runs the Stellar CLI and returns what it printed; its progress goes to the terminal. */
const stellar = (...args) =>
  execFileSync("stellar", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
const invoke = (contract, ...call) =>
  stellar("contract", "invoke", "--id", contract, "--source", admin, "--network", NETWORK, "--", ...call);

for (const identity of [admin, publisher]) {
  try {
    stellar("keys", "address", identity);
  } catch {
    stellar("keys", "generate", identity, "--network", NETWORK, "--fund");
  }
}
// The publisher runs without the CLI: it reads its key from .env. The key is never printed.
const env = new URL(".env", root);
if (!existsSync(env) || !readFileSync(env, "utf8").includes("STELLAR_SECRET=")) {
  appendFileSync(env, `STELLAR_SECRET=${stellar("keys", "secret", publisher)}\n`, { mode: 0o600 });
}

const { consumerId, guards, references, feeds } = JSON.parse(readFileSync(new URL("feeds.json", root), "utf8"));
const adminAddress = stellar("keys", "address", admin);
const testSigner = !process.env.SIGNER_KEYS;
const signers = testSigner
  ? JSON.parse(execFileSync("node", ["scripts/test-signer.mjs", "keygen"], { cwd: root, encoding: "utf8" }))
  : JSON.parse(process.env.SIGNER_KEYS);

// A token of its own for every asset a pool will hold: Blend asks for a price by the
// token's contract address. The admin issues them, so the demo can hand them out.
const tokens = {};
for (const feed of feeds.filter((f) => f.kind === "stock")) {
  const asset = `${feed.symbol}x:${adminAddress}`;
  try {
    tokens[feed.symbol] = stellar("contract", "asset", "deploy", "--asset", asset, "--source", admin, "--network", NETWORK);
  } catch {
    // Already deployed by an earlier run.
    tokens[feed.symbol] = stellar("contract", "id", "asset", "--asset", asset, "--network", NETWORK);
  }
}

// The treasury is an account: it can only receive the pay token with a trustline for it.
if (!process.env.PAY_TOKEN) {
  try {
    stellar("tx", "new", "change-trust", "--line", `USDC:${TESTNET_USDC_ISSUER}`, "--source", admin, "--network", NETWORK);
  } catch {
    // It has one already.
  }
}

stellar("contract", "build");
const config = {
  admin: adminAddress,
  signers,
  quorum: Number(process.env.QUORUM ?? (testSigner ? 2 : 1)),
  chain_id: 2,
  consumer_id: consumerId,
  resolution: 30,
  token: process.env.PAY_TOKEN ?? TESTNET_USDC,
  treasury: adminAddress,
  period_secs: Number(process.env.PERIOD_SECS ?? 600),
  period_price: process.env.PERIOD_PRICE ?? "100000000",
};
const contract = stellar(
  "contract", "deploy", "--wasm", "target/wasm32v1-none/release/guarded_feed.wasm",
  "--source", admin, "--network", NETWORK, "--", "--config", JSON.stringify(config),
);

for (const feed of feeds) {
  const reference = withReferences && references.feeds[feed.symbol];
  const rules = {
    asset: tokens[feed.symbol] ?? feed.token ? { Stellar: tokens[feed.symbol] ?? feed.token } : { Other: feed.symbol },
    free: feed.free,
    ...guards[feed.kind],
    // Never more than the feed has: a price from one exchange is marked as such on-chain.
    min_sources: Math.min(3, feed.sources),
    references: reference
      ? [{ oracle: references[reference[0]], asset: { Other: reference[1] }, decimals: 14, max_dev_bps: reference[2], max_age_secs: 900 }]
      : [],
  };
  invoke(contract, "set_feed", "--feed_id", String(feed.id), "--feed", JSON.stringify(rules));
  console.log(`feed ${feed.id} ${feed.symbol} set`);
}

const deployment = {
  network: NETWORK,
  contract,
  admin: adminAddress,
  publisher: stellar("keys", "address", publisher),
  payToken: config.token,
  signers,
  testSigner,
  references: withReferences,
  tokens,
};
writeFileSync(new URL(`deployments/${process.env.DEPLOYMENT ?? "testnet"}.json`, root), JSON.stringify(deployment, null, 2) + "\n");
console.log(`deployed ${contract}: https://stellar.expert/explorer/testnet/contract/${contract}`);
