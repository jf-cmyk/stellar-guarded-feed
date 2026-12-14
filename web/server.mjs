// The live demo: one process that runs the publisher, serves the page, and lets a visitor
// subscribe to a paid feed or take a loan on the Blend pool without a wallet. Every visitor
// action uses a new testnet account the server creates and funds from the public faucet.
//
//   node web/server.mjs        PORT (default 8080), and the publisher's environment
//
//   DEMO_FAUCET_SECRET   account that holds the tokenized stocks handed to borrowers
//                        (faucet.mjs creates it); without it the loan button is off
import { Asset, contract, Keypair, Networks, rpc } from "@stellar/stellar-sdk";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { newAccount, send as sent, USDC } from "../scripts/account.mjs";
import { connect, round } from "../scripts/publisher.mjs";

const root = new URL("../", import.meta.url);
const UNIT = 10_000_000n;
const EXPLORER = "https://stellar.expert/explorer/testnet";
const [SUPPLY_COLLATERAL, WITHDRAW_COLLATERAL, BORROW, REPAY] = [2, 3, 4, 5]; // Blend's request types
const context = await connect();
const { client: feed, options, feeds, deployment } = context;
const page = readFileSync(new URL("web/index.html", root));
const ledgers = new rpc.Server(options.rpcUrl);
const simulated = deployment.testSigner;
const faucet = process.env.DEMO_FAUCET_SECRET ? Keypair.fromSecret(process.env.DEMO_FAUCET_SECRET) : null;
const paid = feeds.filter((f) => !f.free);

// One transaction at a time from each of the server's own accounts.
let queue = Promise.resolve();
const serial = (work) => (queue = queue.then(work, work));

const log = [];
let lastRound = null;
let cached = { at: 0 };
let waiting = null;
/** A publisher round after everything queued so far. A round already waiting is that round. */
const publish = () =>
  (waiting ??= serial(() => {
    waiting = null;
    return round({ ...context, log: (line) => log.unshift({ at: Date.now(), ...JSON.parse(line) }) }).then(
      () => (lastRound = { at: Date.now() }),
      (error) => (lastRound = { at: Date.now(), error: error.message }),
    );
  }).then(() => {
    log.length = Math.min(log.length, 20);
    cached.at = 0;
  }));
setInterval(publish, Number(process.env.INTERVAL_SECS ?? 30) * 1000);
publish();

/** What the page shows of the chain. */
async function read() {
  const { result: config } = await feed.config();
  const rows = await Promise.all(
    feeds.map(async (f) => {
      const [{ result: quote }, { result: subscription }] = await Promise.all([
        feed.quote({ feed_id: f.id }),
        f.free ? { result: null } : feed.subscription({ feed_id: f.id }),
      ]);
      return {
        id: f.id, symbol: f.symbol, kind: f.kind, free: f.free,
        price: quote ? Number(quote.price) / 1e14 : null,
        conf: quote ? Number(quote.conf) / 1e14 : null,
        publishedAt: quote ? Number(quote.publish_time_us / 1000n) : null,
        status: quote?.status ?? null, sources: quote?.sources ?? null,
        paidUntil: subscription ? Number(subscription.paid_until) * 1000 : null,
        autoRenew: subscription?.auto_renew ?? false,
      };
    }),
  );
  return {
    simulated, contract: deployment.contract, pool: deployment.blend?.pool ?? null, explorer: EXPLORER,
    periodSecs: Number(config.period_secs), periodPrice: Number(config.period_price) / 1e7,
    loans: Boolean(faucet && deployment.blend), feeds: rows,
  };
}
/** Read after every round and at most every 15 seconds, once for all who ask meanwhile. */
function state() {
  if (Date.now() - cached.at > 15_000) {
    const mine = (cached = { at: Date.now(), value: read() });
    mine.value.catch(() => (mine.at = 0));
  }
  return cached.value;
}

const send = async (assembled) => (await sent(assembled)).tx;
const symbolFeed = (symbol) => paid.find((f) => f.symbol === symbol) ?? paid[0];

/** A visitor pays one period of a feed and, if the feed has no auto-renewing payer yet,
 * becomes it with an allowance of two more periods. */
async function subscribe(symbol) {
  const target = symbolFeed(symbol);
  const steps = [];
  const who = await newAccount(options, { usdc: 40 });
  steps.push({ what: `New account ${who.address.slice(0, 6)}… bought 40 testnet USDC`, tx: who.tx });
  const { result: config } = await feed.config();
  const { result: before } = await feed.subscription({ feed_id: target.id });
  const auto_renew = !before?.auto_renew;
  const mine = await who.client(deployment.contract);
  steps.push({
    what: `Paid one period of ${target.symbol}${auto_renew ? ", auto-renewing" : " on top (another payer's auto-renewal is already running)"}`,
    tx: await send(await mine.subscribe({ payer: who.address, feed_id: target.id, periods: 1, auto_renew })),
  });
  if (auto_renew) {
    const usdc = await who.client(deployment.payToken);
    const { sequence } = await ledgers.getLatestLedger();
    steps.push({ what: "Allowed the contract to draw two more periods, for one day", tx: await send(await usdc.approve({ from: who.address, spender: deployment.contract, amount: 2n * BigInt(config.period_price), expiration_ledger: sequence + 17_280 })) });
  }
  await publish();
  steps.push({ what: `Publisher delivered signed prices including ${target.symbol}`, tx: log.find((line) => line.feeds)?.tx });
  return steps;
}

/** A visitor borrows USDC on the Blend pool against one tokenized share, and repays. */
async function borrow(symbol) {
  const target = symbolFeed(symbol);
  const token = deployment.tokens[target.symbol];
  const steps = [];
  const who = await newAccount(options, { trust: [USDC, new Asset(`${target.symbol}x`, deployment.admin)], usdc: 20 });
  steps.push({ what: `New account ${who.address.slice(0, 6)}… created`, tx: who.tx });
  // The feed must be paid for, or Blend gets no price and refuses the loan.
  const { result: subscription } = await feed.subscription({ feed_id: target.id });
  if (Number(subscription?.paid_until ?? 0) * 1000 < Date.now() + 120_000) {
    const mine = await who.client(deployment.contract);
    steps.push({ what: `Paid one period of the ${target.symbol} feed`, tx: await send(await mine.subscribe({ payer: who.address, feed_id: target.id, periods: 1, auto_renew: false })) });
    await publish();
  }
  const { result: price } = await feed.lastprice({ asset: { tag: "Stellar", values: [token] } });
  if (!price) {
    const refused = log.find((line) => line.feeds)?.skipped?.[target.symbol];
    throw new Error(`the ${target.symbol} feed has no price right now${refused ? `: the guard refused the last one (${refused})` : ""}, so the pool lends nothing against it`);
  }
  await serial(async () => {
    const stock = await contract.Client.from({ ...options, publicKey: faucet.publicKey(), ...contract.basicNodeSigner(faucet, Networks.TESTNET), contractId: token });
    steps.push({ what: `Received 1 ${target.symbol}x from the demo's stock faucet`, tx: await send(await stock.transfer({ from: faucet.publicKey(), to: who.address, amount: UNIT })) });
  });
  const value = Number(price.price) / 1e14;
  // Half of what the pool allows: a share counts for 75 %, a USDC debt for 1/0.95.
  const loan = BigInt(Math.floor(value * 0.75 * 0.95 * 0.5 * 100)) * (UNIT / 100n);
  const pool = await who.client(deployment.blend.pool);
  const submit = async (requests) => send(await pool.submit({ from: who.address, spender: who.address, to: who.address, requests }));
  steps.push({
    what: `Put up 1 ${target.symbol}x (${value.toFixed(2)} USD by the feed) and borrowed ${Number(loan) / 1e7} USDC from the Blend pool`,
    tx: await submit([{ request_type: SUPPLY_COLLATERAL, address: token, amount: UNIT }, { request_type: BORROW, address: deployment.payToken, amount: loan }]),
  });
  // The pool keeps only what is owed and gives back only what is there.
  steps.push({
    what: "Repaid the loan and took the share back, so the pool stays funded for the next visitor",
    tx: await submit([{ request_type: REPAY, address: deployment.payToken, amount: loan + UNIT }, { request_type: WITHDRAW_COLLATERAL, address: token, amount: UNIT }]),
  });
  return steps;
}

// One visitor action at a time, and one of each kind a minute per address: each uses the
// public faucet. The address is the one the nearest proxy saw, which a visitor cannot set.
const recent = new Map();
let busy = false;
async function action(request, response, work) {
  const from = request.headers["x-forwarded-for"]?.split(",").at(-1).trim() ?? request.socket.remoteAddress;
  const reply = (code, body) => response.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));
  if (busy) return reply(429, { error: "Another visitor's run is in progress. Try again in a minute." });
  const key = `${from} ${work.name}`;
  if (Date.now() - (recent.get(key) ?? 0) < 60_000) return reply(429, { error: "One run a minute, please." });
  if (recent.size > 1000) recent.clear();
  recent.set(key, Date.now());
  busy = true;
  try {
    reply(200, { steps: await work(new URL(request.url, "http://x").searchParams.get("feed")) });
  } catch (error) {
    console.error(error);
    reply(500, { error: String(error.message ?? error).slice(0, 300) });
  } finally {
    busy = false;
    cached.at = 0;
  }
}

createServer(async (request, response) => {
  const { pathname } = new URL(request.url, "http://x");
  if (request.method === "GET" && pathname === "/") return response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page);
  if (request.method === "GET" && pathname === "/api/state") {
    return state().then(
      (value) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...value, log, lastRound, now: Date.now() })),
      (error) => response.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ error: error.message })),
    );
  }
  if (request.method === "GET" && pathname === "/health") return response.writeHead(lastRound?.error ? 503 : 200).end(lastRound?.error ?? "ok");
  if (request.method === "POST" && pathname === "/api/subscribe") return action(request, response, subscribe);
  if (request.method === "POST" && pathname === "/api/borrow" && faucet && deployment.blend) return action(request, response, borrow);
  response.writeHead(404).end();
}).listen(Number(process.env.PORT ?? 8080), () => console.log(`demo on http://localhost:${process.env.PORT ?? 8080}`));
