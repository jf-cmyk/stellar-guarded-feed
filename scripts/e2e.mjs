// End to end on testnet, against the deployment in deployments/testnet.json: a new account
// buys testnet USDC, subscribes to a paid feed with auto-renewal, the publisher delivers
// signed prices, and the price is read the way a Blend pool reads it. Prints an explorer
// link for every step and fails on the first thing that is not as expected.
//
//   node scripts/e2e.mjs [--renew]     --renew also waits for the first renewal (minutes)
import { Asset, BASE_FEE, contract, Horizon, Keypair, Networks, Operation, rpc, TransactionBuilder } from "@stellar/stellar-sdk";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { connect, round } from "./publisher.mjs";

const HORIZON = "https://horizon-testnet.stellar.org";
const USDC = new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5");
const deployment = JSON.parse(readFileSync(new URL("../deployments/testnet.json", import.meta.url), "utf8"));
const step = (what, tx) => console.log(`${what}\n  https://stellar.expert/explorer/testnet/tx/${tx}`);

const context = await connect();
const { client, options, feeds } = context;
const aapl = feeds.find((f) => f.symbol === "AAPL");
const asset = { tag: "Stellar", values: [deployment.tokens.AAPL] };
const { result: config } = await client.config();
const price = BigInt(config.period_price);

// 1. A new account with testnet USDC, bought with the XLM the faucet gives every account.
const payer = Keypair.random();
const funded = await fetch(`https://friendbot.stellar.org?addr=${payer.publicKey()}`);
assert.ok(funded.ok, "friendbot did not fund the account");
const horizon = new Horizon.Server(HORIZON);
const classic = new TransactionBuilder(await horizon.loadAccount(payer.publicKey()), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
  .addOperation(Operation.changeTrust({ asset: USDC }))
  .addOperation(Operation.pathPaymentStrictReceive({ sendAsset: Asset.native(), sendMax: "2000", destination: payer.publicKey(), destAsset: USDC, destAmount: "50" }))
  .setTimeout(60)
  .build();
classic.sign(payer);
step("payer bought 50 testnet USDC", (await horizon.submitTransaction(classic)).hash);

const asPayer = { ...options, publicKey: payer.publicKey(), ...contract.basicNodeSigner(payer, Networks.TESTNET) };
const feed = await contract.Client.from({ ...asPayer, contractId: deployment.contract });
const usdc = await contract.Client.from({ ...asPayer, contractId: deployment.payToken });
const sent = async (assembled) => {
  const done = await assembled.signAndSend();
  return { result: done.result, tx: done.getTransactionResponse?.txHash };
};

// 2. Unpaid, the feed has no price, whatever the publisher delivers. (An earlier run of
// this script may have left the feed paid for a few more minutes.)
const { result: before } = await client.subscription({ feed_id: aapl.id });
if (Number(before?.paid_until ?? 0) <= Date.now() / 1000) {
  assert.equal((await client.lastprice({ asset })).result ?? null, null, "an unpaid feed must have no price");
  console.log(`${aapl.symbol} is unpaid and has no price`);
}

// 3. One period paid up front; later periods from an allowance of two, valid for a day.
const subscribed = await sent(await feed.subscribe({ payer: payer.publicKey(), feed_id: aapl.id, periods: 1, auto_renew: true }));
step(`subscribed to ${aapl.symbol} until ${new Date(Number(subscribed.result.unwrap()) * 1000).toISOString()}`, subscribed.tx);
const { sequence } = await new rpc.Server(options.rpcUrl).getLatestLedger();
const approved = await sent(await usdc.approve({ from: payer.publicKey(), spender: deployment.contract, amount: 2n * price, expiration_ledger: sequence + 17_280 }));
step("allowed the contract to draw two more periods", approved.tx);

// 4. The publisher now includes the feed, and the price is there under the token's address.
const [delivered] = await round({ ...context, log: () => {} });
const free = feeds.filter((f) => f.free).length;
assert.deepEqual([delivered.feeds, delivered.stored], [free + 1, free + 1], `refused: ${JSON.stringify(delivered.skipped)}`);
step(`publisher stored ${free} free prices and the paid one`, delivered.tx);
const { result: read } = await client.lastprice({ asset });
assert.ok(read.price > 0n && Number(read.timestamp) > Date.now() / 1000 - 120, "no fresh price");
console.log(`${aapl.symbol} read by token address: ${Number(read.price) / 1e14} USD (simulated unless PRICE_SERVICE_URL is set)`);

// 5. Renewal: in the last quarter of the period the publisher draws the next one.
if (process.argv.includes("--renew")) {
  const due = Number(subscribed.result.unwrap()) - Number(config.period_secs) / 4;
  console.log(`waiting ${Math.ceil(due - Date.now() / 1000)} s for the renewal to fall due`);
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, due * 1000 - Date.now()) + 10_000));
  const lines = [];
  await round({ ...context, log: (line) => lines.push(JSON.parse(line)) });
  const renewal = lines.find((line) => line.renew === aapl.symbol);
  assert.ok(renewal?.renewed, "the renewal was not drawn");
  step("renewed from the allowance", renewal.tx);
  const { result: after } = await client.subscription({ feed_id: aapl.id });
  assert.equal(Number(after.paid_until), Number(subscribed.result.unwrap()) + Number(config.period_secs));
}

// 6. The payer ends auto-renewal; what is paid stays paid.
const cancelled = await sent(await feed.cancel({ feed_id: aapl.id }));
step("payer cancelled auto-renewal", cancelled.tx);
assert.equal((await client.subscription({ feed_id: aapl.id })).result.auto_renew, false);
console.log("end to end: ok");
