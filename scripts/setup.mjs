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
//   DELAY_SECS          how long a change by the admin is public before it holds (default 3600)
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { USDC } from "./account.mjs";
import { admin, file, identity, NETWORK, root, stellar, token, trust } from "./cli.mjs";
import { addFeed, build, deployFeed, feeds, payToken, references } from "./feed.mjs";

const publisher = process.env.PUBLISHER_IDENTITY ?? "guarded-feed-publisher";
const withReferences = process.argv.includes("--references");

const adminAddress = identity(admin);
const publisherAddress = identity(publisher);
// The publisher runs without the CLI: it reads its key from .env. The key is never printed.
const env = new URL(".env", root);
if (!existsSync(env) || !readFileSync(env, "utf8").includes("STELLAR_SECRET=")) {
  appendFileSync(env, `STELLAR_SECRET=${stellar("keys", "secret", publisher)}\n`, { mode: 0o600 });
}

const testSigner = !process.env.SIGNER_KEYS;
const signers = testSigner
  ? JSON.parse(execFileSync("node", ["scripts/test-signer.mjs", "keygen"], { cwd: root, encoding: "utf8" }))
  : JSON.parse(process.env.SIGNER_KEYS);

// A token of its own for every asset a pool will hold: Blend asks for a price by the
// token's contract address. The admin issues them, so the demo can hand them out.
const tokens = {};
for (const feed of feeds.filter((f) => f.kind === "stock")) tokens[feed.symbol] = token(`${feed.symbol}x`);

// The treasury is an account: it can only receive the pay token with a trustline for it.
if (!process.env.PAY_TOKEN) trust(`USDC:${USDC.issuer}`, admin);

const wasmHash = build();
const contract = deployFeed(signers, Number(process.env.QUORUM ?? (testSigner ? 2 : 1)));
for (const feed of feeds) {
  const [oracle, symbol, max_dev_bps] = (withReferences && references.feeds[feed.symbol]) || [];
  addFeed(contract, feed, tokens[feed.symbol], oracle && {
    references: [{ oracle: references[oracle], asset: { Other: symbol }, decimals: 14, max_dev_bps, max_age_secs: 900 }],
  });
}

const deployment = {
  network: NETWORK,
  contract,
  wasmHash,
  admin: adminAddress,
  publisher: publisherAddress,
  payToken,
  signers,
  testSigner,
  references: withReferences,
  tokens,
};
writeFileSync(file, JSON.stringify(deployment, null, 2) + "\n");
console.log(`deployed ${contract}: https://stellar.expert/explorer/testnet/contract/${contract}`);
