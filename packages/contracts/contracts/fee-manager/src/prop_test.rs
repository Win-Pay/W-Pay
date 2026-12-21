//! Randomized invariant checks for the fee split.
//!
//! Inputs come from a seeded xorshift generator, so a failure names the seed
//! and rerunning it reproduces the exact case. Set `WPAY_PROP_SEED` to replay
//! one seed, or leave it unset to sweep a fixed range.

use super::*;

const CASES_PER_SEED: u32 = 2_000;
const DEFAULT_SEEDS: u64 = 16;

struct Rng(u64);

impl Rng {
    fn new(seed: u64) -> Self {
        // xorshift needs a nonzero state
        Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1)
    }

    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }

    /// Positive amount with a spread of magnitudes, up to i128::MAX.
    fn amount(&mut self) -> i128 {
        let wide = (((self.next() as i128) << 64) | self.next() as i128) & i128::MAX;
        let shift = (self.next() % 127) as u32;
        (wide >> shift).max(1)
    }

    fn bps(&mut self) -> u32 {
        (self.next() % (MAX_FEE_BPS as u64 + 1)) as u32
    }
}

fn seeds() -> core::ops::Range<u64> {
    match option_env!("WPAY_PROP_SEED").and_then(|s| s.parse::<u64>().ok()) {
        Some(seed) => seed..seed + 1,
        None => 1..DEFAULT_SEEDS + 1,
    }
}

#[test]
fn fee_plus_net_equals_amount_and_fee_is_capped() {
    for seed in seeds() {
        let mut rng = Rng::new(seed);
        for _ in 0..CASES_PER_SEED {
            let amount = rng.amount();
            let bps = rng.bps();
            match split(amount, bps) {
                Ok(s) => {
                    assert_eq!(
                        s.fee + s.net,
                        amount,
                        "seed {seed} amount {amount} bps {bps}"
                    );
                    assert!(
                        s.fee >= 0 && s.net >= 0,
                        "seed {seed} amount {amount} bps {bps}"
                    );
                    // the cap is 10%, so the fee can never exceed a tenth
                    assert!(
                        s.fee <= amount / 10,
                        "seed {seed} amount {amount} bps {bps}"
                    );
                }
                Err(e) => {
                    // the only failure is the multiplication overflowing
                    assert_eq!(e, Error::InvalidInput, "seed {seed}");
                    assert!(
                        amount.checked_mul(bps as i128).is_none(),
                        "seed {seed} amount {amount} bps {bps}"
                    );
                }
            }
        }
    }
}

#[test]
fn higher_rate_never_lowers_the_fee() {
    for seed in seeds() {
        let mut rng = Rng::new(seed);
        for _ in 0..CASES_PER_SEED {
            let amount = rng.amount() / 10_000;
            let (a, b) = (rng.bps(), rng.bps());
            let (low, high) = if a <= b { (a, b) } else { (b, a) };
            let lo = split(amount.max(1), low).unwrap();
            let hi = split(amount.max(1), high).unwrap();
            assert!(
                lo.fee <= hi.fee,
                "seed {seed} amount {amount} bps {low}..{high}"
            );
        }
    }
}

#[test]
fn arithmetic_boundaries() {
    let s = split(1, MAX_FEE_BPS).unwrap();
    assert_eq!((s.fee, s.net), (0, 1));

    let s = split(i128::MAX, 0).unwrap();
    assert_eq!((s.fee, s.net), (0, i128::MAX));

    let s = split(i128::MAX, 1).unwrap();
    assert_eq!(s.fee + s.net, i128::MAX);

    assert_eq!(split(i128::MAX, 2), Err(Error::InvalidInput));
    assert_eq!(split(i128::MAX, MAX_FEE_BPS), Err(Error::InvalidInput));

    let s = split(10_000, MAX_FEE_BPS).unwrap();
    assert_eq!((s.fee, s.net), (1_000, 9_000));
}
