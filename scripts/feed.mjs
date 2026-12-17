// Builds and deploys the feed contract, for setup.mjs and attack-setup.mjs.
import { Networks } from "@stellar/stellar-sdk";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { USDC } from "./account.mjs";
import { admin, invoke, NETWORK, root, stellar } from "./cli.mjs";

const WASM = "target/wasm32v1-none/release/guarded_feed.wasm";
export const { consumerId, guards, references, feeds } = JSON.parse(readFileSync(new URL("feeds.json", root), "utf8"));
export const payToken = process.env.PAY_TOKEN ?? USDC.contractId(Networks.TESTNET);

/** Builds the contract; gives the hash of its code. */
export function build() {
  stellar("contract", "build");
  return createHash("sha256").update(readFileSync(new URL(WASM, root))).digest("hex");
}

export function deployFeed(signers, quorum) {
  const adminAddress = stellar("keys", "address", admin);
  const config = {
    admin: adminAddress,
    signers,
    quorum,
    chain_id: 2,
    consumer_id: consumerId,
    resolution: 30,
    token: payToken,
    treasury: adminAddress,
    period_secs: Number(process.env.PERIOD_SECS ?? 600),
    period_price: process.env.PERIOD_PRICE ?? "100000000",
    delay_secs: Number(process.env.DELAY_SECS ?? 3600),
  };
  return stellar("contract", "deploy", "--wasm", WASM, "--source", admin, "--network", NETWORK, "--", "--config", JSON.stringify(config));
}

/** Adds a feed of feeds.json under the guard of its kind; `rules` replaces parts of it. */
export function addFeed(contract, feed, token, rules = {}) {
  invoke(contract, "set_feed", "--feed_id", String(feed.id), "--feed", JSON.stringify({
    asset: token ?? feed.token ? { Stellar: token ?? feed.token } : { Other: feed.symbol },
    free: feed.free,
    ...guards[feed.kind],
    // Never more than the feed has: a price from one exchange is marked as such on-chain.
    min_sources: Math.min(3, feed.sources),
    references: [],
    ...rules,
  }));
  console.log(`feed ${feed.id} ${feed.symbol} set`);
}
