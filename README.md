# Guarded Feed

[![ci](https://github.com/jf-cmyk/stellar-guarded-feed/actions/workflows/ci.yml/badge.svg)](https://github.com/jf-cmyk/stellar-guarded-feed/actions/workflows/ci.yml)

Stock and ETF prices for Stellar lending pools. Blocksize, a market-data provider, signs each
price at the source; a Soroban contract verifies the signatures and answers
`lastprice(token)`, so a Blend pool reads it without an adapter; and anyone with a stake in a
feed pays for it on-chain, in USDC, per feed. A guard in the contract refuses a price that
jumps too far, is too old or has too few sources behind it.

**Live demo, no wallet needed:** [demo-production-1086166c.up.railway.app](https://demo-production-1086166c.up.railway.app) · [video, 3 minutes](https://demo-production-1086166c.up.railway.app/demo.mp4)

- **Run the attack:** two Blend pools on the same contract code get the same signed price, 100
  times too high. The one with the step limit lends nothing more; the one without it lends 600
  USDC against a share worth 231. (Simulated prices and test keys, real contracts and
  transactions.)
- **Borrow:** a new account puts up a tokenized share on a Blend pool that uses this contract
  as its oracle, borrows USDC and repays, at live prices.
- **Subscribe:** a new account pays for a stock feed, and its price appears.

Built for Stellar Hacks: Full Orbit, from 14 December 2026. What is real and what is a demo
setting is said in [Status](#status).

## For judges

| Criterion | Where to look |
|---|---|
| Working product | The [live demo](https://demo-production-1086166c.up.railway.app): three buttons, each about half a minute on testnet, every transaction linked. Contracts: [feed](https://stellar.expert/explorer/testnet/contract/CA4UXKSRQJTOY2ONEAL2PKHW3DX3C7MULUY5TTMUPCAEE5QS6NXUZKEH), [Blend pool](https://stellar.expert/explorer/testnet/contract/CCVFRKIA2WQL5VBXREVXLCMCFBYMN52IJDH5ODWTIOIWJPE5DGU4VMJK). The attack, pool by pool: wrong price [refused](https://stellar.expert/explorer/testnet/tx/b1a674a9052b36b53e31431d530a647483e2d3f241c24bae0f4eada753c33521) and [stored](https://stellar.expert/explorer/testnet/tx/f6dc42050c8e67152bf51205277af5d7aecee90a9c99583fdc94ddfbe99990de), then [600 USDC lent against one share](https://stellar.expert/explorer/testnet/tx/5644a2fad61141fe28d92b34433d851f7bea2015dda7ffc89e3ee2628dbbd505) where it was stored. A loan from start to a filled liquidation, priced by the feed (simulated prices, because it needs a falling one): [borrow](https://stellar.expert/explorer/testnet/tx/fbde9a9fc4d6783f5c1735af055010ed9bf37055696045161d808a3a077caef5), [price falls](https://stellar.expert/explorer/testnet/tx/b0c68a680d5f10b3f18eb65c53cdade7eff4bd413dc14c3adf57ba466be9cac9), [auction opened](https://stellar.expert/explorer/testnet/tx/62acd19f7295600c69573bc334fc388ef2e0074879b00c647525f8d9d083ada7), [auction filled](https://stellar.expert/explorer/testnet/tx/8fede4f0e41acdcece2d733e513144f4d09de016c2ecdab1dfb8c3f4f990aeed). A subscription [paid](https://stellar.expert/explorer/testnet/tx/91506089d4483d4c53bc58a22521a7f76ebcd84fa1d2417ce415358196c832f8). |
| Innovation | Stock and ETF prices signed by the company that makes them, verified inside the contract a Blend pool reads, and paid for per feed by an on-chain subscription that renews from an allowance ([how](#the-subscription)). No oracle adapter, no API key, no invoice. |
| Market fit | [Who it is for](#who-it-is-for) and [why now](#why-now), with sources: what is on Stellar today, what is expected in 2027, and what has no SEP-40 feed. |
| Code quality | One contract ([`lib.rs`](contracts/guarded-feed/src/lib.rs), 21 tests), small scripts without a framework, one dependency. One test runs 2,400 random signed prices against the limits, another alters a message bit by bit. Changes by the admin [wait out a public delay](#who-can-change-what). CI builds the contract and compares its hash with the deployed ones ([check it yourself](#is-the-deployed-code-this-code)). |

## Who it is for

- **A Blend pool operator who wants to take stocks or ETFs as collateral.** This is the first
  customer. A pool names its oracle when it is created and
  [cannot change it later](https://docs.blend.capital/pool-creators/selecting-an-oracle.md),
  and that oracle must answer `lastprice` for every token in the pool.
- **The lenders of such a pool, and the issuer of the token.** If the operator stops paying,
  either can keep the feed alive with one transaction, because anyone may pay for any feed.
- **Any contract that needs a signed stock price**: see [Use it](#use-it-in-your-pool-or-contract).

**What they pay.** A fixed amount per feed and period, whatever the number of readers. A pool
with three stocks pays for three feeds, from its own treasury, and can stop after any period.
The demo charges 10 testnet USDC for 10 minutes, to make renewals visible; the price of a
mainnet feed is not set yet.

## Why now

- **Real-world assets are on Stellar; few are in lending.** Tokenized assets there stood at
  [$4.1 billion at the end of September 2026](https://stellar.org/blog/foundation-news/q3-2026-the-rail-put-to-work).
  The Blend pools that accept them hold [just above $2 million](https://www.redstone.finance/blog/from-issuance-to-markets-pricing-rwas-on-stellar/)
  (August 2026). The same source names round-the-clock pricing as a condition for being
  accepted as collateral. This feed keeps answering while the stock market is closed, with the
  last price, marked as closed and under a tighter step limit. That is a price at any hour, not
  a market at any hour, and a pool's limits should allow for it.
- **Stocks are next, and not there yet.** Assets tokenized by DTC, the US securities
  depository, are [expected on Stellar in the first half of 2027](https://stellar.org/case-studies/dtcc).
  Stocks of the Russell 1000 and index ETFs are examples under consideration, not a promise.
  We know of no single-stock token on Stellar mainnet today, so this feed is ahead of its
  asset, and the shares in this demo are test tokens of our own.
- **Their prices are missing in the form Blend reads.** Stellar's list of
  [oracle providers](https://developers.stellar.org/docs/data/oracles/oracle-providers)
  (read on 17 December 2026) names no single stock. RedStone's SEP-40 feeds cover treasuries,
  funds and one leveraged ETF; Reflector's cover crypto and currencies; Pyth has stocks, as
  signed payloads a caller must bring along, which a Blend pool cannot do.
- **One wrong price is enough.** On 22 February 2026 about $10 million was
  [borrowed from a Blend pool](https://blocksec.com/blog/yieldblox-dao-incident-on-stellar-oracle-misconfiguration-enabled-a-10m-drain)
  after a small trade in a thin market moved its oracle's price about 100 times. The attack
  button replays that effect, not that trade: here the wrong price arrives signed.

**Next to other oracles, not instead of them.** A guard that takes the median of several
oracles is a good answer for an asset that several oracles price, and this feed can be one of
them. For a stock on Stellar we know of no second SEP-40 source to compare with yet. So the
checks here work on what a single signed message says about itself: its signers, age, sources,
spread and distance from the last price. Where a second oracle exists, the guard can
[ask it too](#the-guard).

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
  price that fails is never stored: readers keep the last good one until it is five minutes
  old, then get none. Blend then refuses to borrow or liquidate against it: the pool fails
  closed instead of acting on a doubtful number.
- **Paid on-chain, by subscription.** Free feeds are always published. Any other feed is
  published only while its subscription is paid in USDC: prepaid periods, renewed from an
  allowance the payer limits and can withdraw at any time. No invoice, no API key, no
  off-chain account.
- **SEP-40.** Blend, or any other reader, needs no adapter.
- **Changed in the open.** New settings wait out a delay everyone can watch
  ([below](#who-can-change-what)).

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
| Age | the market data behind it is older than the feed's maximum age, on arrival or when read; the last price of a closed market counts from its signature |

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

### Who can change what

The admin can change the configuration (signers, quorum, subscription price, payment token,
treasury, the delay and the admin itself) and the guard of a feed, but not at once: a change is queued, emits an event, can be read by anyone
with `queued(target)`, and can be applied only after the delay (one hour on testnet, at most
14 days). The admin can drop it before that. Two things need no delay:

- **Adding a new feed**: nobody relies on it yet.
- **Removing a signer**: this only takes trust away. It never lowers the quorum, and it is
  refused if the remaining signers could not reach the quorum, since that would stop every
  feed. With two signers and a quorum of two, as in this demo, a stolen key is replaced
  through the delay; alone it cannot sign a price.

## Use it in your pool or contract

**A Blend pool:** pass the contract's address as `--oracle` when you deploy the pool. That is
all: [`scripts/pool.mjs`](scripts/pool.mjs) does it, and Blend then asks for the price of each
token by its contract address.

**Your own contract:** this is [`examples/reader.rs`](examples/reader.rs), which the contract's
tests compile and run against the real feed:

```rust
use soroban_sdk::{contract, contractclient, contractimpl, contracttype, Address, Env, Symbol};

#[contracttype]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

/// The two SEP-40 calls a Blend pool makes too.
#[contractclient(name = "PriceFeed")]
pub trait Sep40 {
    fn lastprice(env: Env, asset: Asset) -> Option<PriceData>;
    fn decimals(env: Env) -> u32;
}

#[contract]
pub struct Reader;

#[contractimpl]
impl Reader {
    /// What `amount` of a token is worth, in US cents. `None` when the feed has no price it
    /// stands behind: then do nothing, as a Blend pool does.
    pub fn value_in_cents(env: Env, feed: Address, token: Address, amount: i128) -> Option<i128> {
        let feed = PriceFeed::new(&env, &feed);
        let price = feed.lastprice(&Asset::Stellar(token))?.price;
        let token_unit = 10i128.pow(7); // Stellar assets have 7 decimals
        let price_unit = 10i128.pow(feed.decimals());
        Some(amount * price / price_unit * 100 / token_unit)
    }
}
```

**From a terminal**, for BTC on the deployed contract:

```sh
stellar contract invoke --network testnet --id CA4UXKSRQJTOY2ONEAL2PKHW3DX3C7MULUY5TTMUPCAEE5QS6NXUZKEH --source-account GCPIS3TLGGD3V2BFZE6ALSAGJHADHWOBAAKGPYDK2NO4D5OB36AAJBAM \
  -- lastprice --asset '{"Other":"BTC"}'
```

## Status

| Part | State |
|---|---|
| Contract: signature check, guard, SEP-40, subscription, delayed admin changes | Done, 21 tests |
| Publisher, with renewals | Done |
| Testnet deployment, 30 feeds | Done: [`testnet.json`](deployments/testnet.json) trusts the two demo signers of the Blocksize signing service |
| Same code with a test signer and simulated prices | Done: [`testnet-sim.json`](deployments/testnet-sim.json) for the liquidation, [`attack.json`](deployments/attack.json) for the attack (two feeds that differ in the step limit only, each with its own pool) |
| Blend pool priced by the feed; loan to a filled liquidation | Done on testnet |
| Prices | Live Blocksize market data, two signatures per message, 30 of 30 feeds. The signers run with demo keys marked as test keys, which the contract refuses on the public network |
| Demo page: attack, borrow or subscribe with one click, no wallet | Done, [live](https://demo-production-1086166c.up.railway.app) |
| Video | Recorded, not published yet |

Feeds on testnet: 24 crypto feeds and gold (PAXG) free; AAPL, NVDA, TSLA, QQQ and SPY by
subscription, at 10 USDC per feed for a 10-minute period (demo values). Feed ids, tickers
and source counts in [`feeds.json`](feeds.json) are those of the Blocksize feed.

## How to run

Needs Rust, the Stellar CLI 30 and Node 22 or later. One command starts the whole demo:

```sh
git clone https://github.com/jf-cmyk/stellar-guarded-feed.git
cd stellar-guarded-feed
npm ci --ignore-scripts
npm run demo               # then open http://localhost:8080
```

It deploys the contracts and three Blend pools to testnet, with accounts it creates and funds
from the faucet, and then serves the demo page with its own publisher. The deployment takes
about 12 minutes. No key or wallet is needed; the prices are simulated. (The
[live demo](https://demo-production-1086166c.up.railway.app) runs the same code on live prices.)

The tests:

```sh
cargo test                 # the contract
npm test                   # the test signer's message layout, and the README's example
```

The steps of `npm run demo` one by one, and what else there is:

```sh
npm run setup              # deploy the contract and configure the feeds (about 5 minutes)
npm run blend              # a Blend pool with the contract as its oracle
npm run attack-setup       # two more feeds and pools, with and without the step limit
npm run faucet             # shares and pool liquidity for the demo page's visitors
npm start                  # the demo page with its own publisher

npm run attack             # the attack in the terminal
npm run blend-demo         # a loan on the pool, a falling price, a liquidation
npm run demo-check         # start the demo server and press its three buttons
npm run publisher          # only the publisher: prices every 30 s; Ctrl-C to stop
npm run e2e                # with the publisher running: subscribe to AAPL, read its price
```

The scripts print an explorer link for the transactions they send; the publisher prints hashes. `npm run setup` makes
a deployment of your own that trusts the test signer in `scripts/test-signer.mjs`, which
signs simulated prices with throwaway keys from a git-ignored `.env`; it replaces
`deployments/testnet.json` in your clone, and every script then works on yours. The price
service behind the committed `testnet.json` needs an API key, so its prices can be read by
anyone but delivered only by our publisher. The same holds for `testnet-sim.json` and
`attack.json`, whose test signer's keys are ours. To keep `testnet.json` as it is, give
yours a name on every command: `DEPLOYMENT=mine npm run setup`. (`attack-setup` always writes
`attack.json`.) [`.env.example`](.env.example) lists the settings.

### Is the deployed code this code?

The compiler is pinned in [`rust-toolchain.toml`](rust-toolchain.toml), so the same code gives
the same bytes on macOS and on Linux. Both lines print the same hash:

```sh
stellar contract build && shasum -a 256 target/wasm32v1-none/release/guarded_feed.wasm
stellar contract fetch --network testnet --id $(node -p "require('./deployments/testnet.json').contract") | shasum -a 256
```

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
  crypto feeds (PENGU, MSOL) in some rounds, for a spread wider than 1 % or old market data.
- The stock feeds have been watched on US trading days and evenings, not yet over a weekend.
- **The step limit buys time, not truth.** If the signers kept signing a wrong price for five
  minutes, the stored one would age out and the feed would start again at the wrong one. The
  quorum and the signers' own checks stand against that.
- The admin is one demo key. Its changes wait out a delay, but a pool cannot leave its oracle:
  the delay gives borrowers and lenders time to act, not a veto. A change that is ready does
  not expire either: until it is applied or dropped, `queued` shows it.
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
2. A multisig admin and a longer delay.
3. Reader-gated prices: a contract that brings the signed message in its own transaction
   and pays per reader, as the Solana oracle offers, next to the stored feeds.
4. Price history for TWAP readers.
5. Mainnet, with a Blend pool operator as the first subscriber.

## What existed before the hackathon

The Blocksize market-data feed, and the signer service that issues the signed messages
with its message format. They are not in this repository. Everything in this repository
was written during the submission period.
