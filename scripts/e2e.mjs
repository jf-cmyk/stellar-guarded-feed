// End to end on testnet, against the deployment named by DEPLOYMENT: a new account
// buys testnet USDC, subscribes to a paid feed with auto-renewal, the publisher delivers
// signed prices, and the price is read the way a Blend pool reads it. Prints an explorer
// link for every step and fails on the first thing that is not as expected.
//
//   node scripts/e2e.mjs [--renew]     --renew also waits for the first renewal (minutes)
import { rpc } from "@stellar/stellar-sdk";
import assert from "node:assert/strict";
import { newAccount, send as sent } from "./account.mjs";
import { connect, round } from "./publisher.mjs";

const step = (what, tx) => console.log(`${what}\n  https://stellar.expert/explorer/testnet/tx/${tx}`);

const context = await connect();
const { client, options, feeds, deployment } = context;
const aapl = feeds.find((f) => f.symbol === "AAPL");
const asset = { tag: "Stellar", values: [deployment.tokens.AAPL] };
const { result: config } = await client.config();
const price = BigInt(config.period_price);

// 1. A new account with testnet USDC, bought with the XLM the faucet gives every account.
const payer = await newAccount(options, { usdc: 50 });
step("payer bought 50 testnet USDC", payer.tx);
const feed = await payer.client(deployment.contract);
const usdc = await payer.client(deployment.payToken);

// 2. Unpaid, the feed has no price, whatever the publisher delivers. (An earlier run of
// this script may have left the feed paid for a few more minutes.)
const { result: before } = await client.subscription({ feed_id: aapl.id });
if (Number(before?.paid_until ?? 0) <= Date.now() / 1000) {
  assert.equal((await client.lastprice({ asset })).result ?? null, null, "an unpaid feed must have no price");
  console.log(`${aapl.symbol} is unpaid and has no price`);
}

// 3. One period paid up front; later periods from an allowance of two, valid for a day.
const subscribed = await sent(await feed.subscribe({ payer: payer.address, feed_id: aapl.id, periods: 1, auto_renew: true }));
step(`subscribed to ${aapl.symbol} until ${new Date(Number(subscribed.result.unwrap()) * 1000).toISOString()}`, subscribed.tx);
const { sequence } = await new rpc.Server(options.rpcUrl).getLatestLedger();
const approved = await sent(await usdc.approve({ from: payer.address, spender: deployment.contract, amount: 2n * price, expiration_ledger: sequence + 17_280 }));
step("allowed the contract to draw two more periods", approved.tx);

// 4. The publisher now includes the feed, and the price is there under the token's address.
const [delivered] = await round({ ...context, log: () => {} });
// The guard may refuse a real price (a wide spread, say): that is its job, but not here.
assert.equal(delivered.skipped[aapl.symbol], undefined, `the guard refused ${aapl.symbol}: ${delivered.skipped[aapl.symbol]}`);
step(`publisher stored ${delivered.stored} of ${delivered.feeds} prices, the paid one among them; refused: ${JSON.stringify(delivered.skipped)}`, delivered.tx);
const { result: read } = await client.lastprice({ asset });
assert.ok(read.price > 0n && Number(read.timestamp) > Date.now() / 1000 - 120, "no fresh price");
console.log(`${aapl.symbol} read by token address: ${Number(read.price) / 1e14} USD${deployment.testSigner ? " (simulated)" : ""}`);

// 5. Renewal: in the last quarter of the period the publisher draws the next one.
if (process.argv.includes("--renew")) {
  const due = Number(subscribed.result.unwrap()) - Number(config.period_secs) / 4;
  console.log(`waiting ${Math.ceil(due - Date.now() / 1000)} s for the renewal to fall due`);
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, due * 1000 - Date.now()) + 10_000));
  const lines = [];
  await round({ ...context, log: (line) => lines.push(JSON.parse(line)) });
  const renewal = lines.find((line) => line.renew === aapl.symbol);
  const { result: after } = await client.subscription({ feed_id: aapl.id });
  assert.equal(Number(after.paid_until), Number(subscribed.result.unwrap()) + Number(config.period_secs), "the renewal was not drawn");
  // Anyone may trigger a renewal: on a deployment with a second publisher, that one may have.
  if (renewal?.renewed) step("renewed from the allowance", renewal.tx);
  else console.log("renewed from the allowance, triggered by another publisher");
}

// 6. The payer ends auto-renewal; what is paid stays paid.
const cancelled = await sent(await feed.cancel({ feed_id: aapl.id }));
step("payer cancelled auto-renewal", cancelled.tx);
assert.equal((await client.subscription({ feed_id: aapl.id })).result.auto_renew, false);
console.log("end to end: ok");
