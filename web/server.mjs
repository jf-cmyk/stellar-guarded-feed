// The live demo: one process that runs the publisher, serves the page, and lets a visitor
// replay the attack, take a loan on the Blend pool or subscribe to a paid feed without a
// wallet. A loan and a subscription use a new testnet account the server creates and funds
// from the public faucet; the attack has its own two accounts and contracts.
//
//   node web/server.mjs        PORT (default 8080), and the publisher's environment
//
//   DEMO_FAUCET_SECRET   account that holds the tokenized stocks handed to borrowers
//                        (faucet.mjs creates it); without it the loan button is off
//   ATTACK_SECRETS, TEST_SIGNER_SEEDS   throwaway keys of the attack stage (attack-setup.mjs
//                        creates them); without them the attack button is off
import { Asset, contract, Keypair, Networks, rpc } from "@stellar/stellar-sdk";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { byteRange } from "./range.mjs";
import { newAccount, send as sent, USDC } from "../scripts/account.mjs";
import { attack, connectAttack } from "../scripts/attack.mjs";
import { connect, round } from "../scripts/publisher.mjs";

const root = new URL("../", import.meta.url);
const UNIT = 10_000_000n;
const EXPLORER = "https://stellar.expert/explorer/testnet";
const [SUPPLY_COLLATERAL, WITHDRAW_COLLATERAL, BORROW, REPAY] = [2, 3, 4, 5]; // Blend's request types
const context = await connect();
const { client: feed, options, feeds, deployment } = context;
const page = readFileSync(new URL("web/index.html", root));
const files = new Map([["/demo.mp4", "video/mp4"], ["/demo.jpg", "image/jpeg"]].map(([path, type]) => [path, [type, readFileSync(new URL(`web${path}`, root))]]));
const ledgers = new rpc.Server(options.rpcUrl);
const simulated = deployment.testSigner;
const faucet = process.env.DEMO_FAUCET_SECRET ? Keypair.fromSecret(process.env.DEMO_FAUCET_SECRET) : null;
const paid = feeds.filter((f) => !f.free);
// The stage is a deployment of its own: if it is missing, the rest of the page still works.
let stage = null;
async function openStage() {
  stage = await connectAttack().catch((error) => console.error(`no attack stage yet: ${error.message}`));
  if (!stage) setTimeout(openStage, 60_000);
}
if (process.env.ATTACK_SECRETS) openStage();
else console.log("no ATTACK_SECRETS: the attack button is off");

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
        publishedAt: quote ? Number(quote.time) * 1000 : null,
        status: quote?.status ?? null, sources: quote?.sources ?? null,
        paidUntil: subscription ? Number(subscription.paid_until) * 1000 : null,
        autoRenew: subscription?.auto_renew ?? false,
      };
    }),
  );
  return {
    simulated, contract: deployment.contract, pool: deployment.blend?.pool ?? null, explorer: EXPLORER,
    periodSecs: Number(config.period_secs), periodPrice: Number(config.period_price) / 1e7,
    loans: Boolean(faucet && deployment.blend), attack: stage ? { guarded: stage.stage.guarded, open: stage.stage.open } : null, feeds: rows,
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
async function subscribe(say, symbol) {
  const target = symbolFeed(symbol);
  const who = await newAccount(options, { usdc: 40 });
  say({ what: `New account ${who.address.slice(0, 6)}… bought 40 testnet USDC`, tx: who.tx });
  const { result: config } = await feed.config();
  const { result: before } = await feed.subscription({ feed_id: target.id });
  const auto_renew = !before?.auto_renew;
  const mine = await who.client(deployment.contract);
  say({
    what: `Paid one period of ${target.symbol}${auto_renew ? ", auto-renewing" : " on top (another payer's auto-renewal is already running)"}`,
    tx: await send(await mine.subscribe({ payer: who.address, feed_id: target.id, periods: 1, auto_renew })),
  });
  if (auto_renew) {
    const usdc = await who.client(deployment.payToken);
    const { sequence } = await ledgers.getLatestLedger();
    say({ what: "Allowed the contract to draw two more periods, for one day", tx: await send(await usdc.approve({ from: who.address, spender: deployment.contract, amount: 2n * BigInt(config.period_price), expiration_ledger: sequence + 17_280 })) });
  }
  await publish();
  if (lastRound.error) throw new Error(`the feed is paid, but the publisher's round failed: ${lastRound.error}`);
  const { tx, skipped } = log.find((line) => line.feeds);
  const refused = skipped[target.symbol];
  say({ what: refused ? `Publisher delivered the ${target.symbol} price, and the guard refused it: ${refused}` : `Publisher delivered signed prices including ${target.symbol}`, tx });
}

/** A visitor borrows USDC on the Blend pool against one tokenized share, and repays. */
async function borrow(say, symbol) {
  const target = symbolFeed(symbol);
  const token = deployment.tokens[target.symbol];
  const who = await newAccount(options, { trust: [USDC, new Asset(`${target.symbol}x`, deployment.admin)], usdc: 20 });
  say({ what: `New account ${who.address.slice(0, 6)}… created`, tx: who.tx });
  // The feed must be paid for, or Blend gets no price and refuses the loan.
  const { result: subscription } = await feed.subscription({ feed_id: target.id });
  if (Number(subscription?.paid_until ?? 0) * 1000 < Date.now() + 120_000) {
    const mine = await who.client(deployment.contract);
    say({ what: `Paid one period of the ${target.symbol} feed`, tx: await send(await mine.subscribe({ payer: who.address, feed_id: target.id, periods: 1, auto_renew: false })) });
    await publish();
  }
  const { result: price } = await feed.lastprice({ asset: { tag: "Stellar", values: [token] } });
  if (!price) {
    const refused = log.find((line) => line.feeds)?.skipped?.[target.symbol];
    throw new Error(`the ${target.symbol} feed has no price right now${refused ? `: the guard refused the last one (${refused})` : ""}, so the pool lends nothing against it`);
  }
  await serial(async () => {
    const stock = await contract.Client.from({ ...options, publicKey: faucet.publicKey(), ...contract.basicNodeSigner(faucet, Networks.TESTNET), contractId: token });
    say({ what: `Received 1 ${target.symbol}x from the demo's stock faucet`, tx: await send(await stock.transfer({ from: faucet.publicKey(), to: who.address, amount: UNIT })) });
  });
  const value = Number(price.price) / 1e14;
  // Half of what the pool allows: a share counts for 75 %, a USDC debt for 1/0.95.
  const loan = BigInt(Math.floor(value * 0.75 * 0.95 * 0.5 * 100)) * (UNIT / 100n);
  const pool = await who.client(deployment.blend.pool);
  const submit = async (requests) => send(await pool.submit({ from: who.address, spender: who.address, to: who.address, requests }));
  say({
    what: `Put up 1 ${target.symbol}x (${value.toFixed(2)} USD by the feed) and borrowed ${Number(loan) / 1e7} USDC from the Blend pool`,
    tx: await submit([{ request_type: SUPPLY_COLLATERAL, address: token, amount: UNIT }, { request_type: BORROW, address: deployment.payToken, amount: loan }]),
  });
  // The pool keeps only what is owed and gives back only what is there.
  say({
    what: "Repaid the loan and took the share back, so the pool stays funded for the next visitor",
    tx: await submit([{ request_type: REPAY, address: deployment.payToken, amount: loan + UNIT }, { request_type: WITHDRAW_COLLATERAL, address: token, amount: UNIT }]),
  });
}

/** Both pools of the attack stage, side by side. It restores everything it changed. */
const replay = (say) => attack(stage, say);

// One visitor action at a time, and one of each kind a minute per address: they share the
// public faucet and the attack stage. The address is the one the nearest proxy saw, which a
// visitor cannot set. The reply is one JSON object per line, each sent as its step is done.
const recent = new Map();
let busy = false;
async function action(request, response, work) {
  const from = request.headers["x-forwarded-for"]?.split(",").at(-1).trim() ?? request.socket.remoteAddress;
  const say = (step) => response.write(`${JSON.stringify(step)}\n`);
  const refuse = (error) => response.writeHead(429, { "content-type": "application/x-ndjson" }).end(JSON.stringify({ error }));
  if (busy) return refuse("Another run is in progress. Try again in a minute.");
  const key = `${from} ${work.name}`;
  if (Date.now() - (recent.get(key) ?? 0) < 60_000) return refuse("One run a minute, please.");
  if (recent.size > 1000) recent.clear();
  recent.set(key, Date.now());
  busy = true;
  response.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store", "x-accel-buffering": "no" });
  response.flushHeaders();
  try {
    await work(say, new URL(request.url, "http://x").searchParams.get("feed"));
    say({ done: true });
  } catch (error) {
    console.error(error);
    say({ error: String(error.message ?? error).slice(0, 300) });
  } finally {
    response.end();
    busy = false;
    cached.at = 0;
  }
}

createServer(async (request, response) => {
  const pathname = request.url.split("?")[0]; // not new URL(): it throws on "//"
  if (request.method === "GET" && pathname === "/") return response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page);
  if (files.has(pathname) && ["GET", "HEAD"].includes(request.method)) {
    const [type, bytes] = files.get(pathname);
    const range = byteRange(request.headers.range, bytes.length);
    if (request.headers.range && !range) return response.writeHead(416, { "content-range": `bytes */${bytes.length}` }).end();
    const [first, last] = range ?? [0, bytes.length - 1];
    const head = { "content-type": type, "accept-ranges": "bytes", "cache-control": "public, max-age=3600", "content-length": last - first + 1 };
    return response.writeHead(range ? 206 : 200, range ? { ...head, "content-range": `bytes ${first}-${last}/${bytes.length}` } : head).end(bytes.subarray(first, last + 1));
  }
  if (request.method === "GET" && pathname === "/api/state") {
    return state().then(
      (value) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...value, log, lastRound, now: Date.now() })),
      (error) => response.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ error: error.message })),
    );
  }
  if (request.method === "GET" && pathname === "/health") return response.writeHead(lastRound?.error ? 503 : 200).end(lastRound?.error ?? "ok");
  if (request.method === "POST" && pathname === "/api/attack" && stage) return action(request, response, replay);
  if (request.method === "POST" && pathname === "/api/subscribe") return action(request, response, subscribe);
  if (request.method === "POST" && pathname === "/api/borrow" && faucet && deployment.blend) return action(request, response, borrow);
  response.writeHead(404).end();
}).listen(Number(process.env.PORT ?? 8080), () => console.log(`demo on http://localhost:${process.env.PORT ?? 8080}`));
