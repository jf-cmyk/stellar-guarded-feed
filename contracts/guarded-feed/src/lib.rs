//! A guarded SEP-40 price feed, written by signed Blocksize price messages and paid for with
//! a USDC subscription per feed.
//!
//! Anyone may deliver a message: the signatures are the authority, not the sender. A price
//! is stored only if it passes the feed's guard, and read only while it is fresh and paid
//! for. A refused price is never stored: readers keep the last good one until it is too old,
//! and then get none (fail closed).
//!
//! Signed message v1, little-endian: a 40-byte header and `n_feeds` 32-byte entries.
//! Header: magic "BSZO" [4], version u8 (1), format u8 (2 = Stellar), flags u16 (bit 0: test
//! signer), chain_id u32, consumer_id u32, sequence u64, publish_time_us i64,
//! valid_for_ms u32, n_feeds u8, reserved [3].
//! Entry: feed_id u32, exponent i8, status u8, source_count u16, price i64, conf u64,
//! feed_age_ms u32, reserved u32.
#![no_std]
use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, token, Address, Bytes, BytesN, Env, Symbol, Vec,
};

const MAGIC: [u8; 4] = *b"BSZO";
const VERSION: u8 = 1;
/// Solana messages carry 1 and are refused here, as Solana refuses this one.
const FORMAT_STELLAR: u8 = 2;
const FLAG_TEST_SIGNER: u16 = 1;
const HEADER_LEN: usize = 40;
const FEED_LEN: usize = 32;
const MAX_FEEDS: usize = 30;
const MAX_LEN: usize = HEADER_LEN + MAX_FEEDS * FEED_LEN;
/// `chain_id` of the public network: the only one where test signers are refused.
const CHAIN_PUBNET: u32 = 1;
/// A ledger's close time runs a little behind the signers' clocks.
const MAX_AHEAD_SECS: u64 = 60;
const MAX_SIGNERS: u32 = 8;
/// A queued change must still be on the ledger when its delay is over.
const MAX_DELAY_SECS: u64 = 14 * 86_400;

/// Every price is returned with this many decimals (SEP-40 has one value per oracle).
pub const DECIMALS: u32 = 14;
const BPS: i128 = 10_000;

const STATUS_LIVE: u32 = 0;
const STATUS_MARKET_CLOSED: u32 = 1;

// In ledgers. Updates keep what they use on the ledger for thirty days, topped up once a day.
const TTL_DAY: u32 = 17_280;
const TTL_EXTEND: u32 = 30 * TTL_DAY;
const TTL_THRESHOLD: u32 = TTL_EXTEND - TTL_DAY;

/// What `update` did with each feed of a message, in message order.
pub mod outcome {
    pub const STORED: u32 = 0;
    /// The feed is not configured here.
    pub const UNKNOWN: u32 = 1;
    /// A paid feed without an active subscription.
    pub const UNPAID: u32 = 2;
    /// Not newer than the stored price.
    pub const NOT_NEWER: u32 = 3;
    /// Halted or degraded, or market closed on a feed that does not accept that.
    pub const STATUS: u32 = 4;
    pub const TOO_FEW_SOURCES: u32 = 5;
    pub const CONF_TOO_WIDE: u32 = 6;
    /// Further from the stored price than the feed allows.
    pub const JUMP: u32 = 7;
    /// Further from the reference oracle than the feed allows.
    pub const REFERENCE: u32 = 8;
    /// Zero, negative or not representable with `DECIMALS`.
    pub const BAD_PRICE: u32 = 9;
    /// The market data behind the price is older than the feed allows.
    pub const STALE: u32 = 10;
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    BadMessage = 1,
    WrongChain = 2,
    WrongConsumer = 3,
    Expired = 4,
    Quorum = 5,
    UnknownSigner = 6,
    UnknownFeed = 7,
    BadConfig = 8,
    FreeFeed = 9,
    BadPeriods = 10,
    NoAutoRenew = 11,
    NotDue = 12,
    /// Another payer's auto-renewal is running for the feed.
    RenewalTaken = 13,
    /// No change is waiting for this target.
    NothingQueued = 14,
    /// The change is still inside its delay.
    TooEarly = 15,
}

/// The SEP-40 asset type.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

/// The SEP-40 price type.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub admin: Address,
    /// Ed25519 keys of the Blocksize signers, the same that sign for Solana.
    pub signers: Vec<BytesN<32>>,
    /// Distinct signers a message needs.
    pub quorum: u32,
    /// 1 public network, 2 testnet, any other number a local network.
    pub chain_id: u32,
    /// The consumer the price service issues this contract's messages for.
    pub consumer_id: u32,
    /// Seconds between updates, as SEP-40 `resolution` reports it.
    pub resolution: u32,
    /// The token subscriptions are paid in (USDC).
    pub token: Address,
    pub treasury: Address,
    pub period_secs: u64,
    /// Price of one period of one feed, in the token's smallest unit.
    pub period_price: i128,
    /// How long a change by the admin is public before it can take effect.
    pub delay_secs: u64,
}

/// A second oracle a feed's price is checked against before it is stored.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Reference {
    /// Any SEP-40 oracle (Reflector, RedStone).
    pub oracle: Address,
    pub asset: Asset,
    pub decimals: u32,
    pub max_dev_bps: u32,
    /// An older reference price says nothing and is ignored.
    pub max_age_secs: u64,
}

/// One feed and its guard.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Feed {
    /// What readers ask for: a token's contract address (Blend does) or a symbol.
    pub asset: Asset,
    /// Free feeds are always stored; any other only while its subscription is paid.
    pub free: bool,
    /// A stored price older than this is not returned.
    pub max_age_secs: u64,
    /// Largest step from the stored price while that is still fresh. A larger one is
    /// refused, so the feed goes stale and starts again from the next price after that.
    pub max_jump_bps: u32,
    /// The same limit while the underlying market is closed; 0 refuses such prices.
    pub closed_jump_bps: u32,
    pub min_sources: u32,
    /// Largest confidence interval, relative to the price.
    pub max_conf_bps: u32,
    /// Other oracles the price must agree with; none for an asset only this feed has.
    pub references: Vec<Reference>,
}

/// A stored price with what the guard saw.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Quote {
    /// With `DECIMALS` decimals, as `conf` is.
    pub price: i128,
    pub conf: i128,
    /// When the message was signed: orders the updates.
    pub publish_time_us: u64,
    /// When the market last gave this price, in seconds: what its age is counted from.
    pub time: u64,
    pub status: u32,
    pub sources: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Subscription {
    /// Whose allowance `renew` draws on, and who may cancel that.
    pub payer: Address,
    pub paid_until: u64,
    pub auto_renew: bool,
}

/// One signer's signature over the whole message.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Signature {
    pub key: BytesN<32>,
    pub signature: BytesN<64>,
}

/// What a queued change replaces: the configuration, or the guard of one feed.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Target {
    Config,
    Feed(u32),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Change {
    Config(Config),
    Feed(Feed),
}

/// A change by the admin that anyone can read before it takes effect.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Queued {
    pub change: Change,
    /// From this time on the admin may apply it.
    pub ready_at: u64,
}

#[contracttype]
enum Key {
    Config,
    Assets,
    Feed(u32),
    FeedOf(Asset),
    Quote(u32),
    Subscription(u32),
    Queued(Target),
}

#[contractevent]
pub struct Skipped {
    #[topic]
    pub feed_id: u32,
    pub outcome: u32,
}

#[contractevent]
pub struct Subscribed {
    #[topic]
    pub feed_id: u32,
    pub payer: Address,
    pub paid_until: u64,
    pub auto_renew: bool,
}

#[contractevent]
pub struct Renewed {
    #[topic]
    pub feed_id: u32,
    pub paid_until: u64,
}

/// The payer's allowance or balance did not cover a period: the feed lapses at `paid_until`.
#[contractevent]
pub struct RenewFailed {
    #[topic]
    pub feed_id: u32,
    pub paid_until: u64,
}

#[contractevent]
pub struct Cancelled {
    #[topic]
    pub feed_id: u32,
}

#[contractevent]
pub struct ChangeQueued {
    #[topic]
    pub target: Target,
    pub change: Change,
    pub ready_at: u64,
}

#[contractevent]
pub struct ChangeApplied {
    #[topic]
    pub target: Target,
}

#[contractevent]
pub struct ChangeDropped {
    #[topic]
    pub target: Target,
}

#[contractevent]
pub struct SignerRemoved {
    #[topic]
    pub signer: BytesN<32>,
}

/// The one call made to a reference oracle.
#[contractclient(name = "ReferenceClient")]
pub trait ReferenceOracle {
    fn lastprice(env: Env, asset: Asset) -> Option<PriceData>;
}

fn le<const N: usize>(bytes: &[u8], at: usize) -> [u8; N] {
    let mut out = [0; N];
    out.copy_from_slice(&bytes[at..at + N]);
    out
}

fn config(env: &Env) -> Config {
    env.storage().instance().get(&Key::Config).unwrap()
}

fn check_config(config: &Config) -> Result<(), Error> {
    let signers = config.signers.len();
    let distinct = (0..signers).all(|i| {
        let key = config.signers.get_unchecked(i);
        config.signers.first_index_of(&key) == Some(i)
    });
    if !(1..=MAX_SIGNERS).contains(&signers)
        || !distinct
        || !(1..=signers).contains(&config.quorum)
        || config.period_secs == 0
        || config.period_price <= 0
        || config.delay_secs > MAX_DELAY_SECS
    {
        return Err(Error::BadConfig);
    }
    Ok(())
}

/// `value` x 10^`exponent` with `DECIMALS` decimals, if that is a whole number that fits.
fn scaled(value: i128, exponent: i8) -> Option<i128> {
    let shift = u32::try_from(DECIMALS as i32 + exponent as i32).ok()?;
    value.checked_mul(10i128.checked_pow(shift)?)
}

/// Whether the guard `feed` can take the place `feed_id`: the limits make sense, and the
/// asset a feed answers for never changes or answers twice.
fn check_feed(env: &Env, feed_id: u32, feed: &Feed) -> Result<(), Error> {
    let store = env.storage().persistent();
    let owner: Option<u32> = store.get(&Key::FeedOf(feed.asset.clone()));
    let before: Option<Feed> = store.get(&Key::Feed(feed_id));
    if feed.max_age_secs == 0
        || feed.max_jump_bps == 0
        || feed.max_conf_bps == 0
        || feed.min_sources == 0
        || before.is_some_and(|b| b.asset != feed.asset)
        || owner.is_some_and(|id| id != feed_id)
    {
        return Err(Error::BadConfig);
    }
    Ok(())
}

/// Publishes a change by the admin; it replaces one already waiting for the same target.
fn queue(env: &Env, target: Target, change: Change) -> u64 {
    let ready_at = env.ledger().timestamp() + config(env).delay_secs;
    let key = Key::Queued(target);
    let store = env.storage().persistent();
    let queued = Queued {
        change: change.clone(),
        ready_at,
    };
    store.set(&key, &queued);
    store.extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND);
    ChangeQueued {
        target,
        change,
        ready_at,
    }
    .publish(env);
    ready_at
}

fn drop_queued(env: &Env, target: Target) -> Result<(), Error> {
    let key = Key::Queued(target);
    let store = env.storage().persistent();
    if !store.has(&key) {
        return Err(Error::NothingQueued);
    }
    store.remove(&key);
    ChangeDropped { target }.publish(env);
    Ok(())
}

fn active(env: &Env, feed_id: u32, feed: &Feed, now: u64) -> bool {
    let paid =
        || -> Option<Subscription> { env.storage().persistent().get(&Key::Subscription(feed_id)) };
    feed.free || paid().is_some_and(|s| s.paid_until > now)
}

/// Applies the guard to one entry of a verified message and stores the price if it passes.
fn judge(env: &Env, now: u64, publish_time_us: u64, entry: &[u8]) -> u32 {
    let feed_id = u32::from_le_bytes(le(entry, 0));
    let exponent = entry[4] as i8;
    let status = entry[5] as u32;
    let sources = u16::from_le_bytes(le(entry, 6)) as u32;
    let store = env.storage().persistent();
    let Some(feed) = store.get::<_, Feed>(&Key::Feed(feed_id)) else {
        return outcome::UNKNOWN;
    };
    for key in [
        Key::Feed(feed_id),
        Key::FeedOf(feed.asset.clone()),
        Key::Assets,
    ] {
        store.extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND);
    }
    if !active(env, feed_id, &feed, now) {
        return outcome::UNPAID;
    }
    let stored: Option<Quote> = store.get(&Key::Quote(feed_id));
    if stored
        .as_ref()
        .is_some_and(|q| publish_time_us <= q.publish_time_us)
    {
        return outcome::NOT_NEWER;
    }
    let closed = status == STATUS_MARKET_CLOSED;
    if status != STATUS_LIVE && !(closed && feed.closed_jump_bps > 0) {
        return outcome::STATUS;
    }
    // The last price of a closed market is old by nature; the feed has accepted that above.
    let age_ms = if closed {
        0
    } else {
        u32::from_le_bytes(le(entry, 24)) as u64
    };
    let time = publish_time_us.saturating_sub(age_ms * 1000) / 1_000_000;
    if now > time + feed.max_age_secs {
        return outcome::STALE;
    }
    if sources < feed.min_sources {
        return outcome::TOO_FEW_SOURCES;
    }
    let price = scaled(i64::from_le_bytes(le(entry, 8)) as i128, exponent);
    let conf = scaled(u64::from_le_bytes(le(entry, 16)) as i128, exponent);
    let (Some(price), Some(conf)) = (price.filter(|p| *p > 0), conf) else {
        return outcome::BAD_PRICE;
    };
    // The products below cannot overflow: |price| and conf are below 2^64 x 10^14 < 2^111.
    if conf * BPS > price * feed.max_conf_bps as i128 {
        return outcome::CONF_TOO_WIDE;
    }
    let limit = if closed {
        feed.closed_jump_bps
    } else {
        feed.max_jump_bps
    };
    let fresh = |q: &&Quote| now <= q.time + feed.max_age_secs;
    if stored
        .as_ref()
        .filter(fresh)
        .is_some_and(|q| (price - q.price).abs() * BPS > q.price * limit as i128)
    {
        return outcome::JUMP;
    }
    for reference in feed.references.iter() {
        // An oracle that fails, has no price or an old one says nothing: only a fresh
        // price that disagrees stops this one.
        let theirs = ReferenceClient::new(env, &reference.oracle).try_lastprice(&reference.asset);
        if let Ok(Ok(Some(theirs))) = theirs {
            let shift = DECIMALS.checked_sub(reference.decimals);
            let value = shift.and_then(|s| theirs.price.checked_mul(10i128.checked_pow(s)?));
            let value =
                value.filter(|v| *v > 0 && now <= theirs.timestamp + reference.max_age_secs);
            let off = |v: i128| (price - v).abs().checked_mul(BPS);
            if value.is_some_and(|v| {
                off(v).is_none_or(|off| {
                    v.checked_mul(reference.max_dev_bps as i128)
                        .is_none_or(|most| off > most)
                })
            }) {
                return outcome::REFERENCE;
            }
        }
    }
    let key = Key::Quote(feed_id);
    store.set(
        &key,
        &Quote {
            price,
            conf,
            publish_time_us,
            time,
            status,
            sources,
        },
    );
    store.extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND);
    outcome::STORED
}

#[contract]
pub struct GuardedFeed;

#[contractimpl]
impl GuardedFeed {
    pub fn __constructor(env: Env, config: Config) {
        if let Err(error) = check_config(&config) {
            panic_with_error!(&env, error);
        }
        env.storage().instance().set(&Key::Config, &config);
    }

    /// Queues a new configuration: signers, quorum, prices, admin and the delay itself.
    /// Returns the time from which the admin may `apply` it.
    pub fn set_config(env: Env, config: Config) -> Result<u64, Error> {
        self::config(&env).admin.require_auth();
        check_config(&config)?;
        Ok(queue(&env, Target::Config, Change::Config(config)))
    }

    /// Adds a feed at once, since nobody relies on it yet, or queues a new guard for a feed
    /// that exists. Returns the time from which the new settings hold or may be applied.
    pub fn set_feed(env: Env, feed_id: u32, feed: Feed) -> Result<u64, Error> {
        config(&env).admin.require_auth();
        check_feed(&env, feed_id, &feed)?;
        let store = env.storage().persistent();
        if store.has(&Key::Feed(feed_id)) {
            return Ok(queue(&env, Target::Feed(feed_id), Change::Feed(feed)));
        }
        let mut assets = Self::assets(env.clone());
        assets.push_back(feed.asset.clone());
        store.set(&Key::Assets, &assets);
        store.set(&Key::FeedOf(feed.asset.clone()), &feed_id);
        store.set(&Key::Feed(feed_id), &feed);
        for key in [Key::Assets, Key::FeedOf(feed.asset), Key::Feed(feed_id)] {
            store.extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND);
        }
        Ok(env.ledger().timestamp())
    }

    /// Puts a queued change into effect once its delay is over. Only the admin may, so a
    /// change that was queued and forgotten is never sprung by a stranger.
    pub fn apply(env: Env, target: Target) -> Result<(), Error> {
        config(&env).admin.require_auth();
        let queued = Self::queued(env.clone(), target).ok_or(Error::NothingQueued)?;
        if env.ledger().timestamp() < queued.ready_at {
            return Err(Error::TooEarly);
        }
        match (target, queued.change) {
            (Target::Config, Change::Config(config)) => {
                env.storage().instance().set(&Key::Config, &config);
            }
            (Target::Feed(feed_id), Change::Feed(feed)) => {
                env.storage().persistent().set(&Key::Feed(feed_id), &feed);
            }
            _ => return Err(Error::BadConfig), // never queued
        }
        env.storage().persistent().remove(&Key::Queued(target));
        ChangeApplied { target }.publish(&env);
        Ok(())
    }

    /// Drops a queued change.
    pub fn drop_change(env: Env, target: Target) -> Result<(), Error> {
        config(&env).admin.require_auth();
        drop_queued(&env, target)
    }

    /// The change waiting for a target, for anyone who wants to look before it applies.
    pub fn queued(env: Env, target: Target) -> Option<Queued> {
        env.storage().persistent().get(&Key::Queued(target))
    }

    /// Removes a signer at once: the one change that only takes trust away. It never lowers
    /// the quorum, and is refused if too few signers would be left to reach it. (Then one
    /// stolen key cannot reach the quorum either, and its replacement can wait out the
    /// delay.) A queued configuration is dropped, as it may name the removed signer.
    pub fn remove_signer(env: Env, signer: BytesN<32>) -> Result<(), Error> {
        let mut config = config(&env);
        config.admin.require_auth();
        let index = config.signers.first_index_of(&signer);
        config.signers.remove(index.ok_or(Error::UnknownSigner)?);
        if config.signers.len() < config.quorum {
            return Err(Error::Quorum);
        }
        env.storage().instance().set(&Key::Config, &config);
        let _ = drop_queued(&env, Target::Config);
        SignerRemoved { signer }.publish(&env);
        Ok(())
    }

    /// Checks a signed message and stores every price in it that passes its feed's guard.
    /// Returns one `outcome` per feed of the message. Open to anyone.
    pub fn update(env: Env, message: Bytes, signatures: Vec<Signature>) -> Result<Vec<u32>, Error> {
        let config = config(&env);
        let len = message.len() as usize;
        if len <= HEADER_LEN || len > MAX_LEN || !(len - HEADER_LEN).is_multiple_of(FEED_LEN) {
            return Err(Error::BadMessage);
        }
        let mut buffer = [0u8; MAX_LEN];
        message.copy_into_slice(&mut buffer[..len]);
        let (header, entries) = buffer[..len].split_at(HEADER_LEN);
        let flags = u16::from_le_bytes(le(header, 6));
        let publish_time_us = i64::from_le_bytes(le(header, 24));
        if header[0..4] != MAGIC
            || header[4] != VERSION
            || header[5] != FORMAT_STELLAR
            || flags & !FLAG_TEST_SIGNER != 0
            || header[36] as usize != entries.len() / FEED_LEN
            || header[37..40] != [0; 3]
            || entries.chunks(FEED_LEN).any(|e| e[28..32] != [0; 4])
            || publish_time_us < 0
        {
            return Err(Error::BadMessage);
        }
        let test_on_pubnet = flags & FLAG_TEST_SIGNER != 0 && config.chain_id == CHAIN_PUBNET;
        if test_on_pubnet || u32::from_le_bytes(le(header, 8)) != config.chain_id {
            return Err(Error::WrongChain);
        }
        if u32::from_le_bytes(le(header, 12)) != config.consumer_id {
            return Err(Error::WrongConsumer);
        }
        let now = env.ledger().timestamp();
        let publish_time_us = publish_time_us as u64;
        let published = publish_time_us / 1_000_000;
        let valid_for = (u32::from_le_bytes(le(header, 32)) as u64).div_ceil(1000);
        if published > now + MAX_AHEAD_SECS || now > published + valid_for {
            return Err(Error::Expired);
        }

        // Each signature must be a configured signer's, over exactly these bytes, once.
        let mut seen = 0u32;
        for signed in signatures.iter() {
            let Some(index) = config.signers.first_index_of(&signed.key) else {
                return Err(Error::UnknownSigner);
            };
            if seen & (1 << index) != 0 {
                return Err(Error::Quorum);
            }
            seen |= 1 << index;
            // Fails the whole call if the signature is not valid.
            env.crypto()
                .ed25519_verify(&signed.key, &message, &signed.signature);
        }
        if seen.count_ones() < config.quorum {
            return Err(Error::Quorum);
        }

        let mut outcomes = Vec::new(&env);
        for entry in entries.chunks(FEED_LEN) {
            let outcome = judge(&env, now, publish_time_us, entry);
            if outcome != outcome::STORED {
                let feed_id = u32::from_le_bytes(le(entry, 0));
                Skipped { feed_id, outcome }.publish(&env);
            }
            outcomes.push_back(outcome);
        }
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND);
        Ok(outcomes)
    }

    /// Pays `periods` periods of a feed from `payer`, on top of what is already paid.
    /// With `auto_renew`, `renew` may draw later periods from `payer`'s allowance to this
    /// contract (SEP-41 `approve`, which carries its own expiry). A feed has one such payer,
    /// until they cancel or a renewal fails: a second one is refused, or a stranger could
    /// end a feed's renewals for the price of one period. Anyone may pay for any feed.
    /// Returns the time the feed is paid until.
    pub fn subscribe(
        env: Env,
        payer: Address,
        feed_id: u32,
        periods: u32,
        auto_renew: bool,
    ) -> Result<u64, Error> {
        payer.require_auth();
        let config = config(&env);
        if Self::feed(env.clone(), feed_id)
            .ok_or(Error::UnknownFeed)?
            .free
        {
            return Err(Error::FreeFeed);
        }
        let amount = config.period_price.checked_mul(periods as i128);
        let time = config.period_secs.checked_mul(periods as u64);
        let (Some(amount), Some(time)) = (amount.filter(|_| periods > 0), time) else {
            return Err(Error::BadPeriods);
        };
        let key = Key::Subscription(feed_id);
        let store = env.storage().persistent();
        let before: Option<Subscription> = store.get(&key);
        if auto_renew
            && before
                .as_ref()
                .is_some_and(|s| s.auto_renew && s.payer != payer)
        {
            return Err(Error::RenewalTaken);
        }
        token::TokenClient::new(&env, &config.token).transfer(&payer, &config.treasury, &amount);

        let now = env.ledger().timestamp();
        let mut subscription = before.unwrap_or(Subscription {
            payer: payer.clone(),
            paid_until: 0,
            auto_renew: false,
        });
        subscription.paid_until = subscription.paid_until.max(now) + time;
        if auto_renew {
            subscription.payer = payer.clone();
            subscription.auto_renew = true;
        }
        store.set(&key, &subscription);
        store.extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND);
        Subscribed {
            feed_id,
            payer,
            paid_until: subscription.paid_until,
            auto_renew: subscription.auto_renew,
        }
        .publish(&env);
        Ok(subscription.paid_until)
    }

    /// Draws one more period from the payer's allowance. Open to anyone, in the last
    /// quarter of the paid time or after it. Returns false, and ends auto-renewal, if the
    /// allowance or balance does not cover it.
    pub fn renew(env: Env, feed_id: u32) -> Result<bool, Error> {
        let config = config(&env);
        let key = Key::Subscription(feed_id);
        let store = env.storage().persistent();
        let subscription: Option<Subscription> = store.get(&key);
        let mut subscription = subscription
            .filter(|s| s.auto_renew)
            .ok_or(Error::NoAutoRenew)?;
        let now = env.ledger().timestamp();
        if subscription.paid_until > now + config.period_secs / 4 {
            return Err(Error::NotDue);
        }
        let paid = token::TokenClient::new(&env, &config.token).try_transfer_from(
            &env.current_contract_address(),
            &subscription.payer,
            &config.treasury,
            &config.period_price,
        );
        let paid = matches!(paid, Ok(Ok(())));
        if paid {
            subscription.paid_until = subscription.paid_until.max(now) + config.period_secs;
        } else {
            subscription.auto_renew = false;
        }
        store.set(&key, &subscription);
        store.extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND);
        let paid_until = subscription.paid_until;
        if paid {
            Renewed {
                feed_id,
                paid_until,
            }
            .publish(&env);
        } else {
            RenewFailed {
                feed_id,
                paid_until,
            }
            .publish(&env);
        }
        Ok(paid)
    }

    /// Ends auto-renewal. What is paid stays paid.
    pub fn cancel(env: Env, feed_id: u32) -> Result<(), Error> {
        let key = Key::Subscription(feed_id);
        let store = env.storage().persistent();
        let subscription: Option<Subscription> = store.get(&key);
        let mut subscription = subscription
            .filter(|s| s.auto_renew)
            .ok_or(Error::NoAutoRenew)?;
        subscription.payer.require_auth();
        subscription.auto_renew = false;
        store.set(&key, &subscription);
        Cancelled { feed_id }.publish(&env);
        Ok(())
    }

    pub fn subscription(env: Env, feed_id: u32) -> Option<Subscription> {
        env.storage().persistent().get(&Key::Subscription(feed_id))
    }

    pub fn config(env: Env) -> Config {
        config(&env)
    }

    pub fn feed(env: Env, feed_id: u32) -> Option<Feed> {
        env.storage().persistent().get(&Key::Feed(feed_id))
    }

    pub fn feed_of(env: Env, asset: Asset) -> Option<u32> {
        env.storage().persistent().get(&Key::FeedOf(asset))
    }

    /// The price of a feed with what the guard saw, under the rules of `lastprice`.
    pub fn quote(env: Env, feed_id: u32) -> Option<Quote> {
        let store = env.storage().persistent();
        let feed: Feed = store.get(&Key::Feed(feed_id))?;
        let quote: Quote = store.get(&Key::Quote(feed_id))?;
        let now = env.ledger().timestamp();
        let fresh = now <= quote.time + feed.max_age_secs;
        (fresh && active(&env, feed_id, &feed, now)).then_some(quote)
    }

    // SEP-40. A reader gets a price only while it is fresh and, for a paid feed, paid for.

    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        let quote = Self::quote(env.clone(), Self::feed_of(env, asset)?)?;
        Some(PriceData {
            price: quote.price,
            timestamp: quote.time,
        })
    }

    // shortcut: no history is kept, so only the latest price can be asked for. Store a
    // ring of past prices per feed once a reader needs a TWAP.
    pub fn price(env: Env, asset: Asset, timestamp: u64) -> Option<PriceData> {
        Self::lastprice(env, asset).filter(|p| p.timestamp == timestamp)
    }

    pub fn prices(env: Env, asset: Asset, records: u32) -> Option<Vec<PriceData>> {
        let last = Self::lastprice(env.clone(), asset).filter(|_| records > 0)?;
        Some(Vec::from_array(&env, [last]))
    }

    pub fn base(env: Env) -> Asset {
        Asset::Other(Symbol::new(&env, "USD"))
    }

    pub fn assets(env: Env) -> Vec<Asset> {
        let assets = env.storage().persistent().get(&Key::Assets);
        assets.unwrap_or(Vec::new(&env))
    }

    pub fn decimals(_env: Env) -> u32 {
        DECIMALS
    }

    pub fn resolution(env: Env) -> u32 {
        config(&env).resolution
    }
}

mod test;
