// A loan on the Blend pool, priced by the feed contract, from start to liquidation:
// a lender supplies USDC and pays for the AAPL feed, a borrower puts up tokenized AAPL and
// borrows USDC, the AAPL price falls, and the position is put up for liquidation.
// Needs the test signer (the price fall is simulated) and both setup.mjs and blend.mjs.
//
//   node scripts/blend-demo.mjs [--fill]    --fill also waits for the auction and fills it (about 20 minutes)
import { Asset, BASE_FEE, contract, Horizon, Keypair, Networks, Operation, rpc, TransactionBuilder } from "@stellar/stellar-sdk";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { connect, round, setSimulated } from "./publisher.mjs";

const root = new URL("../", import.meta.url);
const USDC = new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5");
const UNIT = 10_000_000n;
const [SUPPLY, SUPPLY_COLLATERAL, BORROW, REPAY, FILL_LIQUIDATION] = [0, 2, 4, 5, 6];
const deployment = JSON.parse(readFileSync(new URL("deployments/testnet.json", root), "utf8"));
assert.ok(deployment.testSigner && deployment.blend, "needs a test-signer deployment with a Blend pool");
const adminIdentity = process.env.ADMIN_IDENTITY ?? "guarded-feed-testnet";
const step = (what, tx) => console.log(`${what}\n  https://stellar.expert/explorer/testnet/tx/${tx}`);

const context = await connect();
const { client: feed, options, feeds } = context;
const aapl = feeds.find((f) => f.symbol === "AAPL");
const aaplToken = deployment.tokens.AAPL;
const AAPLX = new Asset("AAPLx", deployment.admin);
const horizon = new Horizon.Server("https://horizon-testnet.stellar.org");
const server = new rpc.Server(options.rpcUrl);
const quiet = { ...context, log: () => {} };

/** A new funded account, with trustlines and, if asked, USDC bought with its XLM. */
async function account(trust, usdc) {
  const keypair = Keypair.random();
  assert.ok((await fetch(`https://friendbot.stellar.org?addr=${keypair.publicKey()}`)).ok, "friendbot");
  const tx = new TransactionBuilder(await horizon.loadAccount(keypair.publicKey()), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET });
  trust.forEach((asset) => tx.addOperation(Operation.changeTrust({ asset })));
  if (usdc) tx.addOperation(Operation.pathPaymentStrictReceive({ sendAsset: Asset.native(), sendMax: "9000", destination: keypair.publicKey(), destAsset: USDC, destAmount: String(usdc) }));
  const built = tx.setTimeout(60).build();
  built.sign(keypair);
  await horizon.submitTransaction(built);
  const as = { ...options, publicKey: keypair.publicKey(), ...contract.basicNodeSigner(keypair, Networks.TESTNET) };
  return {
    address: keypair.publicKey(),
    pool: await contract.Client.from({ ...as, contractId: deployment.blend.pool }),
    feed: await contract.Client.from({ ...as, contractId: deployment.contract }),
  };
}
const send = async (assembled) => {
  const done = await assembled.signAndSend();
  return { result: done.result, tx: done.getTransactionResponse?.txHash };
};
const submit = async (who, requests) =>
  send(await who.pool.submit({ from: who.address, spender: who.address, to: who.address, requests }));
const request = (request_type, address, amount) => ({ request_type, address, amount });
const aaplPrice = async () => Number((await feed.lastprice({ asset: { tag: "Stellar", values: [aaplToken] } })).result.price) / 1e14;

// 1. The lender funds the pool and pays for the price feed its collateral needs.
const lender = await account([USDC], 320);
step("lender subscribed to the AAPL feed for two periods",
  (await send(await lender.feed.subscribe({ payer: lender.address, feed_id: aapl.id, periods: 2, auto_renew: false }))).tx);
step("lender supplied 250 USDC to the pool", (await submit(lender, [request(SUPPLY, deployment.payToken, 250n * UNIT)])).tx);

// 2. Prices arrive; the borrower receives one tokenized AAPL share from the issuer.
await round(quiet);
const borrower = await account([USDC, AAPLX]);
execFileSync("stellar", ["contract", "invoke", "--id", aaplToken, "--source", adminIdentity, "--network", "testnet", "--send=yes", "--",
  "transfer", "--from", deployment.admin, "--to", borrower.address, "--amount", String(UNIT)], { stdio: "ignore" });

// 3. Collateral in, USDC out: Blend asks the feed contract for both prices here. The loan
// is 92 % of what one share allows (75 % of its value; a USDC debt counts 1/0.95).
const start = await aaplPrice();
const loan = BigInt(Math.floor(start * 0.75 * 0.95 * 0.92 * 100)) * (UNIT / 100n);
const borrowed = await submit(borrower, [request(SUPPLY_COLLATERAL, aaplToken, UNIT), request(BORROW, deployment.payToken, loan)]);
step(`borrower put up 1 AAPLx at ${start.toFixed(2)} USD and borrowed ${Number(loan) / 1e7} USDC`, borrowed.tx);

// 4. The price falls, in steps the feed's guard accepts (at most 5 % a step).
for (let price = start; price > start * 0.905; ) {
  price *= 0.951;
  setSimulated(aapl.id, price / (1 + 0.001)); // below the walk's next step, whatever it is
  const [delivered] = await round(quiet);
  assert.equal(delivered.skipped.AAPL, undefined, `the feed refused the price: ${delivered.skipped.AAPL}`);
  step(`AAPL is now ${(await aaplPrice()).toFixed(2)} USD on-chain`, delivered.tx);
  price = await aaplPrice();
}

// 5. The loan is no longer covered: anyone may put it up for liquidation. Blend accepts a
// share of the position that brings it back to health, so try a few.
let auction;
for (const percent of [100, 75, 50, 25]) {
  try {
    auction = await send(await lender.pool.new_auction({ auction_type: 0, user: borrower.address, bid: [deployment.payToken], lot: [aaplToken], percent }));
    step(`liquidation auction opened for ${percent} % of the position`, auction.tx);
    break;
  } catch (error) {
    if (percent === 25) throw error;
  }
}
console.log(`auction: liquidator repays ${JSON.stringify(Object.fromEntries([...auction.result.bid].map(([k, v]) => [k.slice(0, 6), Number(v) / 1e7])))} of debt for up to ${JSON.stringify(Object.fromEntries([...auction.result.lot].map(([k, v]) => [k.slice(0, 6), Number(v) / 1e7])))} of collateral`);

// 6. The collateral on offer grows for 200 ledgers. Then a liquidator takes it, and repays
// the debt it takes over in the same call.
if (process.argv.includes("--fill")) {
  for (;;) {
    const { sequence } = await server.getLatestLedger();
    if (sequence >= auction.result.block + 200) break;
    await new Promise((resolve) => setTimeout(resolve, 30_000));
    await round(quiet); // prices must stay fresh for the fill
  }
  const debt = [...auction.result.bid][0][1];
  const liquidator = await account([USDC, AAPLX], Math.ceil(Number(debt) / 1e7) + 5);
  const filled = await submit(liquidator, [request(FILL_LIQUIDATION, borrower.address, 100n), request(REPAY, deployment.payToken, debt + UNIT)]);
  step("liquidator filled the auction and repaid the debt", filled.tx);
}
console.log("blend demo: ok");
