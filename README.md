# Guarded Feed

A price oracle for Stellar that a Blend pool can read directly (SEP-40), for assets the
existing oracles do not serve that way: tokenized stocks and ETFs, next to crypto and gold.

- **Signed at the source.** Prices arrive as messages signed by the Blocksize price signers,
  the same message and keys that serve Solana. The contract checks the signatures itself, so
  anyone may deliver a message and nobody can alter one.
- **Guarded.** A price is stored only if it is newer than the last one, from a live market
  (or a closed one, where the feed accepts that with a tighter limit), from enough sources,
  with a narrow enough confidence interval, within a maximum step from the last price, and
  in line with a second oracle where one exists. Anything else leaves the feed without a
  price: it fails closed.
- **Paid on-chain.** Some feeds are free. Any other feed is published only while its
  subscription is paid: prepaid periods in USDC, renewed from an allowance the payer can
  limit and withdraw at any time.

Status: work in progress for Stellar Hacks: Full Orbit (started 14 December 2026). The
contract and its tests are here; the publisher, the Blend demo and the deployment follow.

## Build and test

Needs Rust with the `wasm32v1-none` target and the Stellar CLI 30.

```sh
cargo test
stellar contract build
```

## What already existed

The Blocksize market-data feed and the signer service that issues the signed messages
existed before the hackathon and are not part of this repository. Everything in this
repository was written during the submission period.
