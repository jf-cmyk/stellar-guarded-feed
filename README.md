# Guarded Feed

[![ci](https://github.com/jf-cmyk/stellar-guarded-feed/actions/workflows/ci.yml/badge.svg)](https://github.com/jf-cmyk/stellar-guarded-feed/actions/workflows/ci.yml)

A price oracle for Stellar that a Blend pool reads directly, for the assets lending on
Stellar is waiting for: tokenized stocks and ETFs, next to crypto and gold.

Built for Stellar Hacks: Full Orbit. Work in progress, started 14 December 2026: the
state of each part is in [Status](#status).

**Live demo:** [demo-production-1086166c.up.railway.app](https://demo-production-1086166c.up.railway.app)
needs no wallet. **Subscribe** pays for a stock feed with a new testnet account;
**Borrow** puts up a tokenized share on a Blend pool that uses this contract as its oracle,
borrows USDC and repays. Each step shows its transaction. The prices are live Blocksize
market data, signed by two demo signers; a price the guard refuses is named on the page
with the reason.

## For judges

| Criterion | Where to look |
|---|---|
| Working product | The [live demo](https://demo-production-1086166c.up.railway.app): both buttons run on testnet in about half a minute. Contracts: [feed](https://stellar.expert/explorer/testnet/contract/CAJCZZYL62TY4YN3F6QKWBI4L7TVYUTB3UNFSY3TE2ZAVRSKW3FAHEB3), [Blend pool](https://stellar.expert/explorer/testnet/contract/CB6PIM6NIOHELP6FA2TE2QB27ZA2BVYNHCEJKM5V2C2HK6UXLBSKPNMO). Real signed prices arriving, one refused by the guard: [update](https://stellar.expert/explorer/testnet/tx/8206d88d7fe15ae8d4c216ba6492e16ee0788784d5b97b52b3be2375efb624b4). A loan from start to a filled liquidation, priced by the feed (on the simulated deployment, because it needs a falling price): [borrow](https://stellar.expert/explorer/testnet/tx/5f0a7e07b86a3c9ac28f9716a9f9d243b4cd404a991908a729408e5646402e6a), [price falls](https://stellar.expert/explorer/testnet/tx/d9d5c70a978973004ded6f06df0664f47231fe0b978c80e55ac9fc746311fb4d), [auction opened](https://stellar.expert/explorer/testnet/tx/ee2b27fc5d1ccdbbf06566f2ad1a8877dd555ab0a861185e1a153add8cd89f7b), [auction filled](https://stellar.expert/explorer/testnet/tx/59cda92338276972dfd95621c2ddbd33aa90ba72a19f607303503a2827ada800). A subscription [paid](https://stellar.expert/explorer/testnet/tx/8f23aca65b9cae5ddd81848faa35152e00d74ebf519fc90a34d3d6189b475fad) and [renewed from the allowance](https://stellar.expert/explorer/testnet/tx/ad4be992555afbde715852f8fb725e3300ba4c38566cdd4c74cf50f1f0c15773). |
| Innovation | A SEP-40 feed that verifies signed prices itself, fails closed on ten checks ([the guard](#the-guard)), and is paid per feed by an on-chain USDC subscription with allowance-based renewal ([the subscription](#the-subscription)). Stock and ETF feeds a Blend pool can read without an adapter. |
| Market fit | Tokenized stocks cannot be Blend collateral without a SEP-40 price. The prices are Blocksize market data, signed by Blocksize's signer service, the one that runs as a pilot for Solana and now also signs for Stellar. What is still a demo setting is said in [Status](#status) and [Known limits](#known-limits). |
| Code quality | One contract ([`lib.rs`](contracts/guarded-feed/src/lib.rs), 12 tests), small scripts without a framework, one dependency. `cargo test`, `npm test` and CI. Every on-chain claim above is reproduced by `npm run e2e`, `npm run blend-demo` and `npm run demo-check`. |

## The problem

A lending pool is only as safe as its prices. Stellar has several oracles, and stock and
ETF prices can be had on Stellar, but not in the form a Blend pool needs: Blend asks its
one oracle for `lastprice(token)` through SEP-40 and cannot pass a signed payload along.
An asset without a SEP-40 feed cannot be collateral. And where a feed exists, a pool still
has to trust whatever the oracle last stored, on a weekend as on a Tuesday.

## What this is

One Soroban contract and one small publisher.

- **Signed at the source.** Prices arrive as messages signed by the Blocksize price
  signers: the signing service of Blocksize's signed-price oracle, which runs as a pilot
  on Solana devnet and is not a production service yet. Stellar is its second chain; each
  signer follows the market-data feed itself and signs only a price it would have written
  from its own view. The contract verifies the
  Ed25519 signatures itself, so anyone may deliver a message and nobody can alter one. A
  message signed for Solana is refused here, and the other way round.
- **Guarded.** Every price passes its feed's guard before it is stored (table below). A
  price that fails leaves the feed without a price. Blend then refuses to borrow or
  liquidate against it: the pool fails closed instead of acting on a doubtful number.
- **Paid on-chain, by subscription.** Free feeds are always published. Any other feed is
  published only while its subscription is paid in USDC: prepaid periods, renewed from an
  allowance the payer limits and can withdraw at any time. No invoice, no API key, no
  off-chain account.
- **SEP-40.** Blend, or any other reader, needs no adapter.

```mermaid
flowchart LR
  X[Exchanges] --> B[Blocksize market data]
  B --> S[Price signers<br/>Ed25519, quorum]
  S -- signed message --> P[Publisher<br/>anyone can run it]
  P -- "update(message, signatures)" --> G
  subgraph Stellar
    G[Guarded Feed contract<br/>verify · guard · store]
    R[Reflector<br/>second opinion]
    U[USDC]
    BL[Blend pool]
    G -. "lastprice(asset)" .-> R
    BL -- "lastprice(token), decimals()" --> G
    PAY[Subscriber] -- "subscribe / approve" --> G
    G -- "transfer_from, one period" --> U
  end
```

### The guard

| Check | A price is refused when |
|---|---|
| Signatures | fewer than the quorum of configured signers signed exactly these bytes |
| Chain and consumer | the message was issued for another chain family, network or consumer |
| Validity | it is older than its validity window, or not newer than the stored price |
| Market status | the market is halted or the data degraded; or closed, unless the feed accepts closed-market prices |
| Sources | fewer exchanges stand behind it than the feed requires |
| Confidence | its confidence interval is wider than the feed allows |
| Step | it is further from the stored price than the feed allows (a tighter limit while the market is closed) |
| Second opinion | a fresh price from another SEP-40 oracle disagrees by more than the feed allows |
| Payment | the feed is not free and its subscription has run out |
| Age (on read) | the stored price is older than the feed's maximum age |

A price that steps too far is refused until the stored price has aged out; the feed is
then empty, and the next price starts it again. `update` returns one outcome per feed and
emits an event for each one it refused.

### The subscription

`subscribe(payer, feed, periods, auto_renew)` pays whole periods up front. With
`auto_renew`, anyone may call `renew(feed)` in the last quarter of the paid time, and the
contract draws one more period from the payer's SEP-41 allowance, which has an amount and
an expiry the payer chose. If the allowance or balance does not cover it, auto-renewal
ends with an event and the feed lapses at the paid time. `cancel(feed)` ends auto-renewal;
what is paid stays paid. Anyone may pay for any feed: a pool's lenders can keep its
collateral's feed alive. A feed has one auto-renewing payer at a time, and a second one is
refused, so nobody can end a feed's renewals by taking the payer's place.

Payment is per feed, not per reader: a stored price is public, as SEP-40 requires.

## Status

| Part | State |
|---|---|
| Contract: signature check, guard, SEP-40, subscription | Done, 12 tests |
| Publisher, with renewals | Done |
| Testnet deployment, 30 feeds | Done, twice: [`testnet.json`](deployments/testnet.json) trusts the two demo signers of the Blocksize signing service; [`testnet-sim.json`](deployments/testnet-sim.json) trusts a test signer with simulated prices, for the liquidation script |
| Blend pool priced by the feed; loan to a filled liquidation | Done on testnet |
| Prices | Live Blocksize market data, two signatures per message, 30 of 30 feeds. The signers run with demo keys marked as test keys, which the contract refuses on the public network |
| Demo page: subscribe or borrow with one click, no wallet | Done, [live](https://demo-production-1086166c.up.railway.app) |
| Video | Not yet |

Feeds on testnet: 24 crypto feeds and gold (PAXG) free; AAPL, NVDA, TSLA, QQQ and SPY by
subscription, at 10 USDC per feed for a 10-minute period (demo values). Feed ids, tickers
and source counts in [`feeds.json`](feeds.json) are those of the Blocksize feed.

## Run it

Needs Rust with the `wasm32v1-none` target, the Stellar CLI 30 and Node 22 or later.

```sh
git clone https://github.com/jf-cmyk/stellar-guarded-feed.git
cd stellar-guarded-feed
cargo test                 # the contract
npm ci --ignore-scripts
npm test                   # the test signer's message layout
```

On testnet, with accounts the scripts create and fund from the faucet:

```sh
npm run setup              # deploy the contract and configure the feeds (about 5 minutes)
npm run publisher          # deliver prices every 30 s; Ctrl-C to stop
npm run e2e                # subscribe to AAPL with a new account and read its price
npm run blend              # a Blend pool with the contract as its oracle
npm run blend-demo         # a loan on that pool, to liquidation
npm run faucet             # shares and pool liquidity for the demo page's visitors
npm start                  # the demo page with its own publisher, on http://localhost:8080
npm run demo-check         # start the demo server and press both of its buttons
```

The demo page needs no wallet: for each click the server creates a new testnet account,
funds it from the public faucet and shows every transaction it sends.

Every script prints an explorer link for each transaction it sends. `npm run setup` makes
a deployment of your own that trusts the test signer in `scripts/test-signer.mjs`, which
signs simulated prices with throwaway keys from a git-ignored `.env`; it replaces
`deployments/testnet.json` in your clone, and every script then works on yours. The price
service behind the committed `testnet.json` needs an API key, so its prices can be read by
anyone but delivered only by our publisher. The same holds for `testnet-sim.json`, whose
test signer's keys are ours. To keep both files as they are, give yours a name on every
command: `DEPLOYMENT=mine npm run setup`. [`.env.example`](.env.example) lists the settings.

### About the Blend pool

Blend's shared testnet deployment cannot be used for a pool that lends: a pool needs a
backstop deposit that only Blend's own test tokens can fund. `scripts/blend.mjs` therefore
deploys a stack of its own from the code Blend has installed on testnet, named by hash, so
no Blend code is copied or built here. The pool's oracle is this contract; Blend does not
let a pool change its oracle.

## Known limits

- **The signers are a demo setup.** Two signers with demo keys in one container, next to
  the price service: one break-in could sign any price. The Blocksize signed-price oracle
  is a pilot, not a production service; the keys are marked as test keys and the contract
  refuses those on the public network.
- The guard's limits are first settings, not tuned ones. On real data it refuses a few thin
  crypto feeds (PENGU, MSOL) in most rounds, for a spread wider than 1 %.
- The admin can change signers, quorum and prices at once. The Solana verifier puts this
  behind a timelock; this contract needs the same before mainnet.
- A feed whose subscription lapses stops liquidations too, not only new loans. The events
  and the open `subscribe` are there so that anyone with a stake can keep it paid.
- No price history: `price` and `prices` answer for the latest price only, so a reader
  cannot compute a TWAP from this contract.
- Blend uses one price for collateral and debt. The confidence interval is stored and
  checked, but a reader that wants "price minus confidence" must call `quote`.
- A second oracle that fails or has no fresh price is ignored, not treated as a
  disagreement. No second oracle on Stellar testnet carries stocks, so stock feeds rely on
  the other checks.
- One auto-renewing payer per feed: the first to ask keeps the place until they cancel or
  a renewal fails. Anyone else can still pay periods up front.
- The liquidation in `blend-demo` needs a falling price, so it needs the test signer.

## Roadmap

1. Signers on separate hosts with keys in a vault; guard limits tuned per feed on real data.
2. A timelock on signer and price changes; a multisig admin.
3. Reader-gated prices: a contract that brings the signed message in its own transaction
   and pays per reader, as the Solana oracle offers, next to the stored feeds.
4. Price history for TWAP readers.
5. Mainnet, with a Blend pool operator as the first subscriber.

## What existed before the hackathon

The Blocksize market-data feed, and the signer service that issues the signed messages
with its message format. They are not in this repository. Everything in this repository
was written during the submission period.
