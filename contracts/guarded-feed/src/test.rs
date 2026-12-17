#![cfg(test)]
// Grouped at the decimal point: 65_000_50000000 is 65,000.50 with 8 decimals.
#![allow(clippy::inconsistent_digit_grouping)]
extern crate std;

use {
    super::*,
    ed25519_dalek::{Signer, SigningKey},
    soroban_sdk::{
        testutils::{storage::Persistent as _, Address as _, Ledger},
        token::{StellarAssetClient, TokenClient},
        vec, Env,
    },
    std::vec::Vec as StdVec,
};

const NOW: u64 = 1_800_000_000;
const CHAIN: u32 = 2;
const CONSUMER: u32 = 40;
const PERIOD: u64 = 600;
const PRICE: i128 = 10_0000000; // 10 USDC, 7 decimals
const BTC: u32 = 1;
const GOLD: u32 = 7;
const AAPL: u32 = 100;

/// One feed entry of a message. Prices have 8 decimals unless `exponent` says otherwise.
#[derive(Clone, Copy)]
struct Entry {
    feed_id: u32,
    exponent: i8,
    status: u8,
    sources: u16,
    price: i64,
    conf: u64,
    age_ms: u32,
}

fn entry(feed_id: u32, price: i64) -> Entry {
    Entry {
        feed_id,
        exponent: -8,
        status: 0,
        sources: 12,
        price,
        conf: price as u64 / 10_000, // 1 bp
        age_ms: 0,
    }
}

/// A message as the Blocksize price service writes it for a Stellar config.
fn message(publish_s: u64, entries: &[Entry]) -> StdVec<u8> {
    let mut m = StdVec::new();
    m.extend_from_slice(b"BSZO");
    m.extend_from_slice(&[1, 2]); // version, format: Stellar
    m.extend_from_slice(&1u16.to_le_bytes()); // test signer
    m.extend_from_slice(&CHAIN.to_le_bytes());
    m.extend_from_slice(&CONSUMER.to_le_bytes());
    let publish_us = publish_s * 1_000_000;
    m.extend_from_slice(&publish_us.to_le_bytes()); // sequence
    m.extend_from_slice(&(publish_us as i64).to_le_bytes());
    m.extend_from_slice(&30_000u32.to_le_bytes()); // valid_for_ms
    m.extend_from_slice(&[entries.len() as u8, 0, 0, 0]);
    for e in entries {
        m.extend_from_slice(&e.feed_id.to_le_bytes());
        m.extend_from_slice(&[e.exponent as u8, e.status]);
        m.extend_from_slice(&e.sources.to_le_bytes());
        m.extend_from_slice(&e.price.to_le_bytes());
        m.extend_from_slice(&e.conf.to_le_bytes());
        m.extend_from_slice(&e.age_ms.to_le_bytes());
        m.extend_from_slice(&[0; 4]); // reserved
    }
    m
}

/// A reference oracle whose price the test sets.
#[contract]
struct Other;

#[contractimpl]
impl Other {
    pub fn set(env: Env, price: i128, timestamp: u64) {
        env.storage()
            .instance()
            .set(&0u32, &PriceData { price, timestamp });
    }

    pub fn lastprice(env: Env, _asset: Asset) -> Option<PriceData> {
        env.storage().instance().get(&0u32)
    }
}

struct World {
    env: Env,
    feed: GuardedFeedClient<'static>,
    usdc: TokenClient<'static>,
    keys: [SigningKey; 3],
    payer: Address,
    treasury: Address,
    aapl_token: Address,
    other: OtherClient<'static>,
}

fn guard(env: &Env, asset: Asset, free: bool) -> Feed {
    Feed {
        asset,
        free,
        max_age_secs: 300,
        max_jump_bps: 1_000,
        closed_jump_bps: 0,
        min_sources: 3,
        max_conf_bps: 100,
        references: Vec::new(env),
    }
}

fn world() -> World {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(NOW);
    env.ledger().set_min_persistent_entry_ttl(120_960); // as on the network: 7 days
    let keys = [1u8, 2, 3].map(|seed| SigningKey::from_bytes(&[seed; 32]));
    let signers = keys
        .iter()
        .map(|k| BytesN::from_array(&env, &k.verifying_key().to_bytes()));
    let admin = Address::generate(&env);
    let treasury = Address::generate(&env);
    let payer = Address::generate(&env);
    let usdc = env
        .register_stellar_asset_contract_v2(admin.clone())
        .address();
    StellarAssetClient::new(&env, &usdc).mint(&payer, &(100 * PRICE));
    let config = Config {
        admin,
        signers: Vec::from_iter(&env, signers),
        quorum: 2,
        chain_id: CHAIN,
        consumer_id: CONSUMER,
        resolution: 30,
        token: usdc.clone(),
        treasury: treasury.clone(),
        period_secs: PERIOD,
        period_price: PRICE,
        delay_secs: 0,
    };
    let feed = GuardedFeedClient::new(&env, &env.register(GuardedFeed, (config,)));
    let aapl_token = Address::generate(&env);
    let symbol = |name| Asset::Other(Symbol::new(&env, name));
    feed.set_feed(&BTC, &guard(&env, symbol("BTC"), true));
    feed.set_feed(&GOLD, &guard(&env, symbol("XAU"), true));
    feed.set_feed(
        &AAPL,
        &guard(&env, Asset::Stellar(aapl_token.clone()), false),
    );
    World {
        usdc: TokenClient::new(&env, &usdc),
        other: OtherClient::new(&env, &env.register(Other, ())),
        feed,
        keys,
        payer,
        treasury,
        aapl_token,
        env,
    }
}

impl World {
    fn signed(&self, message: &[u8], signers: &[usize]) -> Vec<Signature> {
        let sign = |&i: &usize| Signature {
            key: BytesN::from_array(&self.env, &self.keys[i].verifying_key().to_bytes()),
            signature: BytesN::from_array(&self.env, &self.keys[i].sign(message).to_bytes()),
        };
        Vec::from_iter(&self.env, signers.iter().map(sign))
    }

    /// Delivers a message signed by the first two signers, published now.
    fn update(&self, entries: &[Entry]) -> Vec<u32> {
        let m = message(self.env.ledger().timestamp(), entries);
        self.feed
            .update(&Bytes::from_slice(&self.env, &m), &self.signed(&m, &[0, 1]))
    }

    /// Changes a feed's guard; the tests of the delay itself set one.
    fn set_feed(&self, feed_id: u32, feed: &Feed) {
        self.feed.set_feed(&feed_id, feed);
        self.feed.apply(&Target::Feed(feed_id));
    }

    fn set_config(&self, config: &Config) {
        self.feed.set_config(config);
        self.feed.apply(&Target::Config);
    }

    fn try_update(&self, m: &[u8], signers: &[usize]) -> Option<Error> {
        let bytes = Bytes::from_slice(&self.env, m);
        match self.feed.try_update(&bytes, &self.signed(m, signers)) {
            Ok(_) => None,
            Err(Ok(error)) => Some(error),
            Err(Err(host)) => panic!("{host:?}"),
        }
    }

    fn pass(&self, seconds: u64) {
        let now = self.env.ledger().timestamp();
        self.env.ledger().set_timestamp(now + seconds);
    }

    fn asset(&self, name: &str) -> Asset {
        Asset::Other(Symbol::new(&self.env, name))
    }

    fn aapl(&self) -> Asset {
        Asset::Stellar(self.aapl_token.clone())
    }
}

#[test]
fn a_signed_price_is_stored_and_read_through_sep_40() {
    let w = world();
    let outcomes = w.update(&[entry(BTC, 6_500_050_000_000), entry(GOLD, 410_025_000_000)]);
    assert_eq!(outcomes, vec![&w.env, outcome::STORED, outcome::STORED]);

    assert_eq!(w.feed.decimals(), 14);
    assert_eq!(w.feed.resolution(), 30);
    assert_eq!(w.feed.base(), w.asset("USD"));
    assert_eq!(
        w.feed.assets(),
        vec![&w.env, w.asset("BTC"), w.asset("XAU"), w.aapl()]
    );
    let btc = PriceData {
        price: 65_000_50000000_000000, // 65,000.50 with 14 decimals
        timestamp: NOW,
    };
    assert_eq!(w.feed.lastprice(&w.asset("BTC")), Some(btc.clone()));
    assert_eq!(w.feed.price(&w.asset("BTC"), &NOW), Some(btc.clone()));
    assert_eq!(w.feed.price(&w.asset("BTC"), &(NOW - 1)), None);
    assert_eq!(w.feed.prices(&w.asset("BTC"), &5), Some(vec![&w.env, btc]));
    let gold = w.feed.quote(&GOLD).unwrap();
    assert_eq!(
        (gold.price, gold.conf, gold.status, gold.sources),
        (4_100_25000000_000000, 41002500_000000, 0, 12)
    );
    // An asset nobody configured, and a feed without a price yet.
    assert_eq!(w.feed.lastprice(&w.asset("DOGE")), None);
    assert_eq!(w.feed.lastprice(&w.aapl()), None);

    // Another exponent lands on the same 14 decimals; one that cannot is refused.
    let bonk = Entry {
        exponent: -10,
        ..entry(BTC, 650_005_000_000_000)
    };
    w.pass(1);
    assert_eq!(w.update(&[bonk]), vec![&w.env, outcome::STORED]);
    assert_eq!(w.feed.quote(&BTC).unwrap().price, 65_000_50000000_000000);
    let too_fine = Entry {
        exponent: -15,
        ..entry(BTC, 1)
    };
    w.pass(1);
    assert_eq!(w.update(&[too_fine]), vec![&w.env, outcome::BAD_PRICE]);
}

#[test]
fn only_a_quorum_of_known_signers_over_these_bytes_is_accepted() {
    let w = world();
    let good = message(NOW, &[entry(BTC, 6_500_000_000_000)]);
    assert_eq!(w.try_update(&good, &[2, 0]), None);

    let later = message(NOW + 1, &[entry(BTC, 6_500_000_000_000)]);
    assert_eq!(w.try_update(&later, &[0]), Some(Error::Quorum));
    assert_eq!(w.try_update(&later, &[1, 1]), Some(Error::Quorum));
    assert_eq!(w.try_update(&later, &[]), Some(Error::Quorum));

    // A key that is not configured, with a valid signature of its own.
    let stranger = SigningKey::from_bytes(&[9; 32]);
    let mut signatures = w.signed(&later, &[0]);
    signatures.push_back(Signature {
        key: BytesN::from_array(&w.env, &stranger.verifying_key().to_bytes()),
        signature: BytesN::from_array(&w.env, &stranger.sign(&later).to_bytes()),
    });
    let bytes = Bytes::from_slice(&w.env, &later);
    assert_eq!(
        w.feed.try_update(&bytes, &signatures),
        Err(Ok(Error::UnknownSigner))
    );

    // Signatures over other bytes: the price was changed after signing.
    let mut forged = later.clone();
    forged[HEADER_LEN + 8] ^= 1;
    let forged = Bytes::from_slice(&w.env, &forged);
    assert!(w
        .feed
        .try_update(&forged, &w.signed(&later, &[0, 1]))
        .is_err());
    assert_eq!(w.feed.quote(&BTC).unwrap().price, 65_000_00000000_000000);
}

#[test]
fn a_message_for_another_chain_consumer_or_time_is_refused() {
    let w = world();
    let good = message(NOW, &[entry(BTC, 6_500_000_000_000)]);
    let with = |at: usize, byte: u8| {
        let mut m = good.clone();
        m[at] = byte;
        m
    };
    // Validly signed, each of them: the signers' keys also sign for Solana.
    assert_eq!(w.try_update(&with(5, 1), &[0, 1]), Some(Error::BadMessage)); // Solana format
    assert_eq!(
        w.try_update(&with(0, b'X'), &[0, 1]),
        Some(Error::BadMessage)
    );
    assert_eq!(w.try_update(&with(4, 2), &[0, 1]), Some(Error::BadMessage));
    assert_eq!(w.try_update(&with(6, 3), &[0, 1]), Some(Error::BadMessage)); // unknown flag
    assert_eq!(w.try_update(&with(36, 2), &[0, 1]), Some(Error::BadMessage)); // feed count
    assert_eq!(w.try_update(&with(39, 1), &[0, 1]), Some(Error::BadMessage)); // reserved
    assert_eq!(
        w.try_update(&good[..HEADER_LEN], &[0, 1]),
        Some(Error::BadMessage)
    );
    assert_eq!(
        w.try_update(&good[..good.len() - 1], &[0, 1]),
        Some(Error::BadMessage)
    );
    assert_eq!(w.try_update(&with(8, 3), &[0, 1]), Some(Error::WrongChain));
    assert_eq!(
        w.try_update(&with(12, 41), &[0, 1]),
        Some(Error::WrongConsumer)
    );

    // Valid for 30 s, and not from further ahead than a minute.
    let old = message(NOW - 31, &[entry(BTC, 6_500_000_000_000)]);
    assert_eq!(w.try_update(&old, &[0, 1]), Some(Error::Expired));
    let early = message(NOW + 61, &[entry(BTC, 6_500_000_000_000)]);
    assert_eq!(w.try_update(&early, &[0, 1]), Some(Error::Expired));
    assert_eq!(w.feed.quote(&BTC), None);
    assert_eq!(
        w.try_update(&message(NOW - 30, &[entry(BTC, 1)]), &[0, 1]),
        None
    );

    // Test signers never serve the public network.
    let mut config = w.feed.config();
    config.chain_id = 1;
    w.set_config(&config);
    assert_eq!(w.try_update(&with(8, 1), &[0, 1]), Some(Error::WrongChain));
}

#[test]
fn the_guard_keeps_a_doubtful_price_out() {
    let w = world();
    let aapl = |price: i64| entry(BTC, price);
    assert_eq!(
        w.update(&[aapl(100_00000000)]),
        vec![&w.env, outcome::STORED]
    );
    let stored = w.feed.quote(&BTC);
    let refused = |e: Entry, why: u32| {
        w.pass(1);
        assert_eq!(w.update(&[e]), vec![&w.env, why]);
        assert_eq!(w.feed.quote(&BTC), stored);
    };

    for status in [1, 2, 3, 200] {
        let e = Entry {
            status,
            ..aapl(100_00000000)
        };
        refused(e, outcome::STATUS);
    }
    let thin = Entry {
        sources: 2,
        ..aapl(100_00000000)
    };
    refused(thin, outcome::TOO_FEW_SOURCES);
    let wide = Entry {
        conf: 1_01000000, // 1.01 %
        ..aapl(100_00000000)
    };
    refused(wide, outcome::CONF_TOO_WIDE);
    refused(aapl(0), outcome::BAD_PRICE);
    refused(aapl(-5), outcome::BAD_PRICE);
    refused(aapl(110_00000001), outcome::JUMP);
    refused(aapl(89_99999999), outcome::JUMP);
    assert_eq!(w.feed.feed(&77), None);
    refused(entry(77, 1), outcome::UNKNOWN);

    // Exactly the limit passes, and an older message never replaces a newer price.
    w.pass(1);
    assert_eq!(
        w.update(&[aapl(110_00000000)]),
        vec![&w.env, outcome::STORED]
    );
    let stale = message(w.env.ledger().timestamp() - 1, &[aapl(109_00000000)]);
    let bytes = Bytes::from_slice(&w.env, &stale);
    let outcomes = w.feed.update(&bytes, &w.signed(&stale, &[0, 1]));
    assert_eq!(outcomes, vec![&w.env, outcome::NOT_NEWER]);

    // One refused feed does not hold back the others in the message.
    w.pass(1);
    assert_eq!(
        w.update(&[aapl(500_00000000), entry(GOLD, 4_100_00000000)]),
        vec![&w.env, outcome::JUMP, outcome::STORED]
    );
}

#[test]
fn a_feed_that_jumped_goes_stale_and_then_starts_again() {
    let w = world();
    w.update(&[entry(BTC, 100_00000000)]);
    // A real move beyond the limit: refused for as long as the stored price is readable.
    w.pass(300);
    assert_eq!(
        w.update(&[entry(BTC, 150_00000000)]),
        vec![&w.env, outcome::JUMP]
    );
    assert!(w.feed.lastprice(&w.asset("BTC")).is_some());
    // Then nobody can read the old price any more, and the next one is a new start.
    w.pass(1);
    assert_eq!(w.feed.lastprice(&w.asset("BTC")), None);
    assert_eq!(w.feed.quote(&BTC), None);
    assert_eq!(
        w.update(&[entry(BTC, 150_00000000)]),
        vec![&w.env, outcome::STORED]
    );
    assert_eq!(w.feed.quote(&BTC).unwrap().price, 150_00000000_000000);
}

#[test]
fn the_age_of_the_market_data_counts_not_only_that_of_the_signature() {
    let w = world();
    let aged = |age_ms: u32| Entry {
        age_ms,
        ..entry(BTC, 100_00000000)
    };
    // Signed just now, but the market last said so longer ago than the feed allows.
    assert_eq!(w.update(&[aged(300_001)]), vec![&w.env, outcome::STALE]);
    assert_eq!(w.feed.lastprice(&w.asset("BTC")), None);
    // 100 seconds old on arrival: readable for the 200 that are left, under its real time.
    w.pass(1);
    let now = w.env.ledger().timestamp();
    assert_eq!(w.update(&[aged(100_000)]), vec![&w.env, outcome::STORED]);
    let price = w.feed.lastprice(&w.asset("BTC")).unwrap();
    assert_eq!(price.timestamp, now - 100);
    w.pass(200);
    assert!(w.feed.lastprice(&w.asset("BTC")).is_some());
    w.pass(1);
    assert_eq!(w.feed.lastprice(&w.asset("BTC")), None);
}

#[test]
fn a_feed_in_use_never_expires_from_the_ledger() {
    let w = world();
    let left = |key: Key| {
        w.env.as_contract(&w.feed.address, || {
            w.env.storage().persistent().get_ttl(&key)
        })
    };
    let btc = w.asset("BTC");
    let keys = || [Key::Feed(BTC), Key::FeedOf(btc.clone()), Key::Assets];
    // A new entry on the network starts with 7 days, so "extend when a day is left" is not enough.
    for key in keys() {
        assert_eq!(left(key), TTL_EXTEND);
    }
    // Two days later an update puts the two days back.
    w.env
        .ledger()
        .with_mut(|l| l.sequence_number += 2 * TTL_DAY);
    w.update(&[entry(BTC, 100_00000000)]);
    for key in keys().into_iter().chain([Key::Quote(BTC)]) {
        assert_eq!(left(key), TTL_EXTEND);
    }
}

#[test]
fn a_closed_market_price_needs_the_feed_to_accept_it() {
    let w = world();
    let closed = |price: i64| Entry {
        status: 1,
        ..entry(GOLD, price)
    };
    assert_eq!(
        w.update(&[closed(100_00000000)]),
        vec![&w.env, outcome::STATUS]
    );
    let mut gold = w.feed.feed(&GOLD).unwrap();
    gold.closed_jump_bps = 200;
    w.set_feed(GOLD, &gold);
    w.pass(1);
    assert_eq!(
        w.update(&[closed(100_00000000)]),
        vec![&w.env, outcome::STORED]
    );
    assert_eq!(w.feed.quote(&GOLD).unwrap().status, 1);
    // The last price before the weekend is old, and still the price.
    w.pass(1);
    let friday = Entry {
        age_ms: 100_000_000,
        ..closed(100_00000000)
    };
    assert_eq!(w.update(&[friday]), vec![&w.env, outcome::STORED]);
    // With nothing to anchor the token, it may move less than in market hours.
    w.pass(1);
    assert_eq!(
        w.update(&[closed(103_00000000)]),
        vec![&w.env, outcome::JUMP]
    );
    w.pass(1);
    assert_eq!(
        w.update(&[entry(GOLD, 103_00000000)]),
        vec![&w.env, outcome::STORED]
    );
}

#[test]
fn a_fresh_reference_that_disagrees_stops_the_price() {
    let w = world();
    let mut gold = w.feed.feed(&GOLD).unwrap();
    gold.references.push_back(Reference {
        oracle: w.other.address.clone(),
        asset: w.asset("XAU"),
        decimals: 8,
        max_dev_bps: 200,
        max_age_secs: 600,
    });
    w.set_feed(GOLD, &gold);
    let gold = |price: i64| w.update(&[entry(GOLD, price)]);

    // No reference price yet: nothing to compare with.
    assert_eq!(gold(4_100_00000000), vec![&w.env, outcome::STORED]);
    w.other.set(&4_000_00000000, &NOW);
    w.pass(1);
    assert_eq!(gold(4_100_00000000), vec![&w.env, outcome::REFERENCE]); // 2.5 % apart
    assert_eq!(gold(4_080_00000000), vec![&w.env, outcome::STORED]); // 2 %
                                                                     // An old reference price, and an oracle that does not answer, say nothing.
    w.pass(600);
    assert_eq!(gold(4_300_00000000), vec![&w.env, outcome::STORED]);
    let mut broken = w.feed.feed(&GOLD).unwrap();
    let mut gone = broken.references.get_unchecked(0);
    gone.oracle = Address::generate(&w.env);
    broken.references.set(0, gone);
    w.set_feed(GOLD, &broken);
    w.pass(1);
    assert_eq!(gold(4_310_00000000), vec![&w.env, outcome::STORED]);
}

#[test]
fn a_paid_feed_has_a_price_only_while_it_is_paid_for() {
    let w = world();
    let aapl = |price: i64| w.update(&[entry(AAPL, price), entry(BTC, 6_500_000_000_000)]);
    // Unpaid: the free feed in the same message is stored, the paid one is not.
    assert_eq!(
        aapl(230_00000000),
        vec![&w.env, outcome::UNPAID, outcome::STORED]
    );
    assert_eq!(w.feed.lastprice(&w.aapl()), None);

    assert_eq!(
        w.feed.subscribe(&w.payer, &AAPL, &2, &false),
        NOW + 2 * PERIOD
    );
    assert_eq!(w.usdc.balance(&w.treasury), 2 * PRICE);
    assert_eq!(w.usdc.balance(&w.payer), 98 * PRICE);
    w.pass(1);
    assert_eq!(
        aapl(230_00000000),
        vec![&w.env, outcome::STORED, outcome::STORED]
    );
    // What Blend asks: the token's contract address.
    assert_eq!(
        w.feed.lastprice(&w.aapl()).unwrap().price,
        230_00000000_000000
    );

    // Anyone may add time, and it is added to what is paid, not to now.
    let friend = Address::generate(&w.env);
    StellarAssetClient::new(&w.env, &w.usdc.address).mint(&friend, &PRICE);
    assert_eq!(
        w.feed.subscribe(&friend, &AAPL, &1, &false),
        NOW + 3 * PERIOD
    );
    assert_eq!(w.feed.subscription(&AAPL).unwrap().payer, w.payer);

    // The last paid second has passed: no new price, and the stored one is not handed out.
    w.pass(3 * PERIOD - 2);
    assert_eq!(
        aapl(231_00000000),
        vec![&w.env, outcome::STORED, outcome::STORED]
    );
    w.pass(1);
    assert_eq!(w.feed.lastprice(&w.aapl()), None);
    assert_eq!(
        aapl(231_00000000),
        vec![&w.env, outcome::UNPAID, outcome::STORED]
    );
    // Paying again brings it back, from now.
    let now = w.env.ledger().timestamp();
    assert_eq!(w.feed.subscribe(&w.payer, &AAPL, &1, &false), now + PERIOD);
    assert!(w.feed.lastprice(&w.aapl()).is_some());

    assert_eq!(
        w.feed.try_subscribe(&w.payer, &BTC, &1, &false),
        Err(Ok(Error::FreeFeed))
    );
    assert_eq!(
        w.feed.try_subscribe(&w.payer, &AAPL, &0, &false),
        Err(Ok(Error::BadPeriods))
    );
    assert_eq!(
        w.feed.try_subscribe(&w.payer, &77, &1, &false),
        Err(Ok(Error::UnknownFeed))
    );
}

#[test]
fn auto_renewal_draws_one_period_at_a_time_from_the_allowance() {
    let w = world();
    assert_eq!(w.feed.try_renew(&AAPL), Err(Ok(Error::NoAutoRenew)));
    w.feed.subscribe(&w.payer, &AAPL, &1, &true);
    // The payer lets the contract take two more periods, and no more.
    w.usdc
        .approve(&w.payer, &w.feed.address, &(2 * PRICE), &1_000);

    // Only in the last quarter of the paid time.
    w.pass(PERIOD * 3 / 4 - 1);
    assert_eq!(w.feed.try_renew(&AAPL), Err(Ok(Error::NotDue)));
    w.pass(1);
    assert!(w.feed.renew(&AAPL));
    assert_eq!(
        w.feed.subscription(&AAPL).unwrap().paid_until,
        NOW + 2 * PERIOD
    );
    assert_eq!(w.usdc.balance(&w.treasury), 2 * PRICE);
    assert_eq!(w.feed.try_renew(&AAPL), Err(Ok(Error::NotDue)));

    // After the paid time has run out, a renewal starts from now.
    w.pass(2 * PERIOD);
    let now = w.env.ledger().timestamp();
    assert!(w.feed.renew(&AAPL));
    assert_eq!(w.feed.subscription(&AAPL).unwrap().paid_until, now + PERIOD);

    // The allowance is used up: nothing is taken, auto-renewal ends, the feed lapses.
    w.pass(PERIOD);
    assert!(!w.feed.renew(&AAPL));
    assert_eq!(w.usdc.balance(&w.treasury), 3 * PRICE);
    let lapsed = w.feed.subscription(&AAPL).unwrap();
    assert_eq!(
        (lapsed.auto_renew, lapsed.paid_until),
        (false, now + PERIOD)
    );
    assert_eq!(w.feed.try_renew(&AAPL), Err(Ok(Error::NoAutoRenew)));
    assert_eq!(w.update(&[entry(AAPL, 1)]), vec![&w.env, outcome::UNPAID]);
}

#[test]
fn the_payer_can_end_auto_renewal_and_keeps_what_is_paid() {
    let w = world();
    w.feed.subscribe(&w.payer, &AAPL, &1, &true);
    w.usdc
        .approve(&w.payer, &w.feed.address, &(5 * PRICE), &1_000);
    w.feed.cancel(&AAPL);
    assert_eq!(
        w.feed.subscription(&AAPL),
        Some(Subscription {
            payer: w.payer.clone(),
            paid_until: NOW + PERIOD,
            auto_renew: false,
        })
    );
    w.pass(PERIOD);
    assert_eq!(w.feed.try_renew(&AAPL), Err(Ok(Error::NoAutoRenew)));
    assert_eq!(w.feed.try_cancel(&AAPL), Err(Ok(Error::NoAutoRenew)));
    assert_eq!(w.usdc.balance(&w.treasury), PRICE);
}

#[test]
fn a_second_payer_cannot_take_over_auto_renewal() {
    let w = world();
    let other = Address::generate(&w.env);
    StellarAssetClient::new(&w.env, &w.usdc.address).mint(&other, &(10 * PRICE));
    w.feed.subscribe(&w.payer, &AAPL, &1, &true);

    // Refused before any money moves; paying without auto-renewal is open to anyone.
    assert_eq!(
        w.feed.try_subscribe(&other, &AAPL, &1, &true),
        Err(Ok(Error::RenewalTaken))
    );
    assert_eq!(w.usdc.balance(&other), 10 * PRICE);
    w.feed.subscribe(&other, &AAPL, &1, &false);
    w.feed.subscribe(&w.payer, &AAPL, &1, &true);
    let now = w.feed.subscription(&AAPL).unwrap();
    assert_eq!(
        (now.payer.clone(), now.paid_until),
        (w.payer.clone(), NOW + 3 * PERIOD)
    );

    // The payer has given no allowance: the first renewal fails and frees the place.
    w.pass(3 * PERIOD);
    assert!(!w.feed.renew(&AAPL));
    w.feed.subscribe(&other, &AAPL, &1, &true);
    assert_eq!(w.feed.subscription(&AAPL).unwrap().payer, other);
}

#[test]
fn the_configuration_is_checked() {
    let w = world();
    let config = w.feed.config();
    let bad = |change: fn(&mut Config)| {
        let mut config = config.clone();
        change(&mut config);
        assert_eq!(w.feed.try_set_config(&config), Err(Ok(Error::BadConfig)));
    };
    bad(|c| c.quorum = 0);
    bad(|c| c.quorum = 4);
    bad(|c| c.period_secs = 0);
    bad(|c| c.period_price = 0);
    bad(|c| c.delay_secs = MAX_DELAY_SECS + 1);
    bad(|c| c.signers.push_back(c.signers.get_unchecked(0)));

    let btc = w.feed.feed(&BTC).unwrap();
    let bad = |feed_id: u32, change: fn(&mut Feed)| {
        let mut feed = btc.clone();
        change(&mut feed);
        assert_eq!(
            w.feed.try_set_feed(&feed_id, &feed),
            Err(Ok(Error::BadConfig))
        );
    };
    bad(BTC, |f| f.max_age_secs = 0);
    bad(BTC, |f| f.max_jump_bps = 0);
    bad(BTC, |f| f.max_conf_bps = 0);
    bad(BTC, |f| f.min_sources = 0);
    // One asset, one feed; and a feed keeps its asset.
    bad(55, |_| ());
    w.feed.set_feed(&55, &guard(&w.env, w.asset("ETH"), true));
    bad(55, |_| ());
    assert_eq!(w.feed.feed_of(&w.asset("ETH")), Some(55));
}

/// A world whose admin changes take an hour.
fn slow_world() -> World {
    let w = world();
    let mut config = w.feed.config();
    config.delay_secs = 3600;
    w.set_config(&config);
    w
}

#[test]
fn a_change_by_the_admin_is_public_for_the_delay_before_it_holds() {
    let w = slow_world();
    let before = w.feed.config();
    let mut wider = w.feed.feed(&BTC).unwrap();
    wider.max_jump_bps = 5_000;
    let mut cheaper = before.clone();
    cheaper.quorum = 1;
    let ready_at = w.env.ledger().timestamp() + 3600;
    assert_eq!(w.feed.set_feed(&BTC, &wider), ready_at);
    assert_eq!(w.feed.set_config(&cheaper), ready_at);

    // Waiting: readable by anyone, without effect, and not to be rushed.
    for (target, change) in [
        (Target::Feed(BTC), Change::Feed(wider.clone())),
        (Target::Config, Change::Config(cheaper.clone())),
    ] {
        assert_eq!(w.feed.queued(&target), Some(Queued { change, ready_at }));
    }
    w.pass(3599);
    for target in [Target::Feed(BTC), Target::Config] {
        assert_eq!(w.feed.try_apply(&target), Err(Ok(Error::TooEarly)));
    }
    assert_eq!(w.feed.config(), before);
    assert_eq!(w.feed.feed(&BTC).unwrap().max_jump_bps, 1_000);

    w.pass(1);
    w.feed.apply(&Target::Feed(BTC));
    w.feed.apply(&Target::Config);
    assert_eq!(w.feed.feed(&BTC), Some(wider));
    assert_eq!(w.feed.config(), cheaper);
    // Once applied, it is gone.
    assert_eq!(
        w.feed.try_apply(&Target::Config),
        Err(Ok(Error::NothingQueued))
    );
}

#[test]
fn a_queued_change_can_be_dropped_and_a_later_one_starts_the_delay_again() {
    let w = slow_world();
    let mut feed = w.feed.feed(&BTC).unwrap();
    feed.max_jump_bps = 2_000;
    w.feed.set_feed(&BTC, &feed);
    w.pass(3000);
    feed.max_jump_bps = 9_000;
    w.feed.set_feed(&BTC, &feed);
    w.pass(600); // an hour after the first, ten minutes after the second
    let target = Target::Feed(BTC);
    assert_eq!(w.feed.try_apply(&target), Err(Ok(Error::TooEarly)));
    w.feed.drop_change(&target);
    w.pass(3600);
    assert_eq!(w.feed.try_apply(&target), Err(Ok(Error::NothingQueued)));
    assert_eq!(
        w.feed.try_drop_change(&target),
        Err(Ok(Error::NothingQueued))
    );
    assert_eq!(w.feed.feed(&BTC).unwrap().max_jump_bps, 1_000);
    // A new feed has no readers yet: it holds at once.
    w.feed.set_feed(&55, &guard(&w.env, w.asset("ETH"), true));
    assert_eq!(w.feed.feed_of(&w.asset("ETH")), Some(55));
}

#[test]
fn a_stolen_signer_key_is_out_at_once_and_stays_out() {
    let w = slow_world();
    let key = |i: usize| BytesN::from_array(&w.env, &w.keys[i].verifying_key().to_bytes());
    // A change queued earlier still names the signer that is about to go.
    w.feed.set_config(&w.feed.config());
    w.feed.remove_signer(&key(0));
    assert_eq!(w.feed.config().signers.len(), 2);
    assert_eq!(w.feed.config().quorum, 2);
    assert_eq!(w.feed.queued(&Target::Config), None);

    let m = message(w.env.ledger().timestamp(), &[entry(BTC, 100_00000000)]);
    assert_eq!(w.try_update(&m, &[0, 1]), Some(Error::UnknownSigner));
    assert_eq!(w.try_update(&m, &[1, 2]), None);

    // Never below the quorum: that would stop every feed.
    assert_eq!(w.feed.try_remove_signer(&key(1)), Err(Ok(Error::Quorum)));
    assert_eq!(
        w.feed.try_remove_signer(&key(0)),
        Err(Ok(Error::UnknownSigner))
    );
    assert_eq!(w.feed.config().signers.len(), 2);
}

#[test]
fn only_the_admin_changes_anything() {
    let w = slow_world();
    w.env.set_auths(&[]); // nobody signs
    let config = w.feed.config();
    let feed = w.feed.feed(&BTC).unwrap();
    assert!(w.feed.try_set_config(&config).is_err());
    assert!(w.feed.try_set_feed(&BTC, &feed).is_err());
    assert!(w.feed.try_set_feed(&55, &feed).is_err());
    assert!(w.feed.try_apply(&Target::Config).is_err());
    assert!(w.feed.try_drop_change(&Target::Config).is_err());
    assert!(w
        .feed
        .try_remove_signer(&config.signers.get_unchecked(0))
        .is_err());
    assert_eq!(w.feed.config(), config);
}

#[test]
fn a_message_altered_in_any_bit_or_length_is_never_accepted() {
    let w = world();
    let m = message(NOW, &[entry(BTC, 100_00000000)]);
    let signatures = w.signed(&m, &[0, 1]);
    let refused = |m: &[u8], signatures: &Vec<Signature>| {
        let bytes = Bytes::from_slice(&w.env, m);
        assert!(w.feed.try_update(&bytes, signatures).is_err());
    };
    for bit in 0..m.len() * 8 {
        let mut altered = m.clone();
        altered[bit / 8] ^= 1 << (bit % 8);
        refused(&altered, &signatures);
    }
    for len in 0..m.len() {
        refused(&m[..len], &signatures);
    }
    let mut longer = m.clone();
    longer.extend_from_slice(&[0; FEED_LEN]);
    refused(&longer, &signatures);
    for bit in 0..64 * 8 {
        let mut altered = signatures.clone();
        let mut one = altered.get_unchecked(1);
        let mut raw = one.signature.to_array();
        raw[bit / 8] ^= 1 << (bit % 8);
        one.signature = BytesN::from_array(&w.env, &raw);
        altered.set(1, one);
        refused(&m, &altered);
    }
    assert_eq!(w.feed.quote(&BTC), None);
    // The untouched message is fine, so the refusals above were for the alterations.
    assert_eq!(w.try_update(&m, &[0, 1]), None);
    assert!(w.feed.quote(&BTC).is_some());
}

/// A small seeded generator (xorshift): the same runs on every machine.
struct Random(u64);

impl Random {
    fn below(&mut self, n: u64) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0 % n
    }
}

#[test]
fn no_sequence_of_signed_prices_gets_past_the_limits() {
    let (mut stored, mut refused) = (0, 0);
    for seed in 1..=60u64 {
        let w = world();
        let rules = w.feed.feed(&BTC).unwrap();
        let mut random = Random(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15));
        let mut market = 100_00000000i64;
        for _ in 0..40 {
            let longest = [400, 40, 40, 40][random.below(4) as usize];
            w.pass(1 + random.below(longest));
            let now = w.env.ledger().timestamp();
            // Mostly small steps, some large, some absurd.
            let percent = match random.below(8) {
                0 => 60 + random.below(90),
                1 => 10_000,
                2 => 0,
                _ => 92 + random.below(17),
            };
            let price = (market as i128 * percent as i128 / 100) as i64;
            let oldest = if random.below(6) == 0 {
                400_000
            } else {
                20_000
            };
            let sent = Entry {
                status: if random.below(8) == 0 {
                    random.below(5) as u8
                } else {
                    0
                },
                sources: if random.below(8) == 0 { 2 } else { 3 },
                conf: price as u64 / 10_000 * random.below(120),
                age_ms: random.below(oldest) as u32,
                ..entry(BTC, price)
            };
            let before = w.feed.quote(&BTC);
            let outcome = w.update(&[sent]).get_unchecked(0);
            let after = w.feed.quote(&BTC);
            if outcome != outcome::STORED {
                refused += 1;
                assert_eq!(after, before, "a refused price changed the feed");
                continue;
            }
            stored += 1;
            market = price;
            let after = after.expect("a stored price can be read");
            assert_eq!(after.price, price as i128 * 1_000_000);
            assert!(after.price > 0 && after.status == 0);
            assert!(after.sources >= rules.min_sources);
            assert!(after.conf * 10_000 <= after.price * rules.max_conf_bps as i128);
            assert!(after.time <= now && now - after.time <= rules.max_age_secs);
            if let Some(before) = before {
                let step = (after.price - before.price).abs();
                assert!(step * 10_000 <= before.price * rules.max_jump_bps as i128);
                assert!(after.publish_time_us > before.publish_time_us);
            }
        }
    }
    // The runs reach both sides of the guard.
    assert!(stored > 500 && refused > 500, "{stored} {refused}");
}

/// The example of the README, against the real contract.
#[path = "../../../examples/reader.rs"]
#[allow(dead_code)] // its trait is only there for the client
mod reader;

#[test]
fn another_contract_reads_a_token_price_as_the_readme_shows() {
    let w = world();
    let reader = reader::ReaderClient::new(&w.env, &w.env.register(reader::Reader, ()));
    let cents = || reader.value_in_cents(&w.feed.address, &w.aapl_token, &2_5000000);
    assert_eq!(cents(), None); // unpaid: no price
    w.feed.subscribe(&w.payer, &AAPL, &1, &false);
    w.update(&[entry(AAPL, 230_00000000)]);
    assert_eq!(cents(), Some(575_00)); // 2.5 shares at 230 USD
    w.pass(301);
    assert_eq!(cents(), None); // too old
}
