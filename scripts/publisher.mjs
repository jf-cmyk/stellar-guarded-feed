// The publisher: every round it fetches signed prices and delivers them to the feed
// contract, and renews the subscriptions that are due. It needs no special rights: the
// contract accepts a signed message from anyone, and anyone may trigger a renewal.
//
//   node scripts/publisher.mjs [--once]
//
// Environment:
//   STELLAR_SECRET       key of the account that pays the network fees (setup.mjs writes it to .env)
//   DEPLOYMENT           which file of deployments/ to work on (default testnet)
//   PRICE_SERVICE_URL    the Blocksize price service, for a deployment that trusts its signers;
//   PRICE_SERVICE_KEY    its API key. A test-signer deployment gets simulated prices instead
//   INTERVAL_SECS        seconds between rounds (default 30)
//   RPC_URL              default https://soroban-testnet.stellar.org
import { contract, Keypair, Networks } from "@stellar/stellar-sdk";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildMessage, loadSeeds, signMessage } from "./test-signer.mjs";

const root = new URL("../", import.meta.url);
const OUTCOMES = ["stored", "unknown feed", "unpaid", "not newer", "status", "too few sources", "confidence too wide", "jump", "reference disagrees", "bad price", "market data too old"];

const walk = new Map(); // the test signer's simulated prices, by feed id

/** Test signer only: the price the simulation continues from, for a scripted scenario. */
export const setSimulated = (feedId, price) => walk.set(feedId, price);

/** Where a simulated price starts: at the price on-chain, if there is a readable one, else
 * at the feed's reference oracle, so the simulation trips neither the step limit nor the
 * reference check; else at the feed's demo price. */
async function start(client, options, feed) {
  const { result: stored } = await client.quote({ feed_id: feed.id });
  if (stored) return Number(stored.price) / 1e14;
  const { result: rules } = await client.feed({ feed_id: feed.id });
  for (const reference of rules?.references ?? []) {
    const oracle = await contract.Client.from({ ...options, contractId: reference.oracle });
    const { result: theirs } = await oracle.lastprice({ asset: reference.asset });
    if (theirs) return Number(theirs.price) / 10 ** reference.decimals;
  }
  return feed.demoPrice;
}

/** Simulated prices: a small random walk. */
async function simulated({ client, options, consumerId }, feeds) {
  for (const feed of feeds) {
    if (!walk.has(feed.id)) walk.set(feed.id, await start(client, options, feed));
  }
  const entries = feeds.map((feed) => {
    const last = walk.get(feed.id);
    const next = last * (1 + (Math.random() - 0.5) * 0.002);
    walk.set(feed.id, next);
    return {
      feedId: feed.id,
      exponent: feed.exponent,
      sources: feed.sources,
      price: BigInt(Math.round(next * 10 ** -feed.exponent)).toString(),
    };
  });
  const message = buildMessage({ chainId: 2, consumerId, publishTimeUs: Date.now() * 1000, feeds: entries });
  return { message, signatures: signMessage(message, loadSeeds().slice(0, 2)) };
}

/** Signed prices from the Blocksize price service. */
async function fromService(feeds) {
  const response = await fetch(`${process.env.PRICE_SERVICE_URL.replace(/\/$/, "")}/v1/price`, {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.PRICE_SERVICE_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ feeds: feeds.map((f) => f.id) }),
    signal: AbortSignal.timeout(10_000),
  });
  const reply = await response.json();
  if (!response.ok) throw new Error(`price service: ${response.status} ${JSON.stringify(reply)}`);
  return {
    message: Buffer.from(reply.message, "hex"),
    signatures: reply.signatures.map((s) => ({ key: s.public_key, signature: s.signature })),
  };
}

/** One round. Returns what happened, for the log and for the tests. */
export async function round(context) {
  const { client, feeds, log = console.log } = context;
  const now = Math.floor(Date.now() / 1000);
  const { result: config } = await client.config();
  const paid = [];
  for (const feed of feeds.filter((f) => !f.free)) {
    const { result: subscription } = await client.subscription({ feed_id: feed.id });
    if (!subscription) continue;
    // In the last quarter of the paid time, as the contract allows it.
    let renewed = false;
    if (subscription.auto_renew && Number(subscription.paid_until) <= now + Number(config.period_secs) / 4) {
      // Refused if another publisher renewed first: that must not cost this round its prices.
      const done = await client.renew({ feed_id: feed.id })
        .then((tx) => tx.signAndSend())
        .then((sent) => ({ renewed: sent.result.unwrap(), tx: sent.getTransactionResponse?.txHash }))
        .catch(() => null);
      renewed = done?.renewed ?? false;
      if (done) log(JSON.stringify({ renew: feed.symbol, ...done }));
    }
    if (renewed || Number(subscription.paid_until) > now) paid.push(feed);
  }
  // Free feeds always; a paid feed only while someone pays for it. One message holds 30.
  const wanted = [...feeds.filter((f) => f.free), ...paid];
  const results = [];
  for (let at = 0; at < wanted.length; at += 30) {
    const batch = wanted.slice(at, at + 30);
    const signed = context.deployment.testSigner ? await simulated(context, batch) : await fromService(batch);
    const signatures = signed.signatures.map((s) => ({
      key: Buffer.from(s.key, "hex"),
      signature: Buffer.from(s.signature, "hex"),
    }));
    // A message is worth nothing after a minute: give up on it then, so the next can go out.
    const sent = await (await client.update({ message: signed.message, signatures }, { timeoutInSeconds: 60 })).signAndSend();
    const outcomes = sent.result.unwrap();
    const skipped = Object.fromEntries(
      batch.map((f, i) => [f.symbol, OUTCOMES[outcomes[i]]]).filter(([, outcome]) => outcome !== "stored"),
    );
    const result = { feeds: batch.length, stored: outcomes.filter((o) => o === 0).length, skipped, tx: sent.getTransactionResponse?.txHash };
    log(JSON.stringify(result));
    results.push(result);
  }
  return results;
}

export async function connect() {
  try {
    process.loadEnvFile(fileURLToPath(new URL(".env", root)));
  } catch {
    // No .env: the environment has the settings.
  }
  const deployment = JSON.parse(readFileSync(new URL(`deployments/${process.env.DEPLOYMENT ?? "testnet"}.json`, root), "utf8"));
  const { consumerId, feeds } = JSON.parse(readFileSync(new URL("feeds.json", root), "utf8"));
  if (!process.env.STELLAR_SECRET) throw new Error("STELLAR_SECRET is not set: run `node scripts/setup.mjs`");
  if (!deployment.testSigner && !process.env.PRICE_SERVICE_URL) throw new Error("this deployment trusts the Blocksize signers: set PRICE_SERVICE_URL and PRICE_SERVICE_KEY");
  const keypair = Keypair.fromSecret(process.env.STELLAR_SECRET);
  const options = {
    rpcUrl: process.env.RPC_URL ?? "https://soroban-testnet.stellar.org",
    networkPassphrase: Networks.TESTNET,
    publicKey: keypair.publicKey(),
    ...contract.basicNodeSigner(keypair, Networks.TESTNET),
  };
  const client = await contract.Client.from({ ...options, contractId: deployment.contract });
  return { client, options, feeds, consumerId, deployment };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const context = await connect();
  const interval = Number(process.env.INTERVAL_SECS ?? 30) * 1000;
  console.log(context.deployment.testSigner ? "prices: SIMULATED by the test signer" : "prices: Blocksize price service");
  for (;;) {
    // A failed round (network, a refused message) must not stop the next one.
    await round(context).catch((error) => console.error(`round failed: ${error.message}`));
    if (process.argv.includes("--once")) break;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}
