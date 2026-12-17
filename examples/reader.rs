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
