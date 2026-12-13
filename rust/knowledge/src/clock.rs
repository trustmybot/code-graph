//! The time and the ids a re-check writes: `new Date().toISOString()` and `newId` of src/id.ts.
use std::hash::{BuildHasher, Hasher, RandomState};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

/// Crockford's base32, the digits of an id.
const ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const TIME_LENGTH: usize = 10;
const RANDOM_LENGTH: usize = 16;

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| {
            u64::try_from(since.as_millis()).unwrap_or(u64::MAX)
        })
}

/// The civil date of a day counted from 1970-01-01 (Howard Hinnant's `civil_from_days`).
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = u32::try_from(doy - (153 * mp + 2) / 5 + 1).unwrap_or(1);
    let month = u32::try_from(if mp < 10 { mp + 3 } else { mp - 9 }).unwrap_or(1);
    let year = yoe + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

/// The UTC time at `millis` since the epoch, as `Date.prototype.toISOString` writes it.
fn iso_of(millis: u64) -> String {
    let millis = i64::try_from(millis).unwrap_or(i64::MAX);
    let (year, month, day) = civil_from_days(millis.div_euclid(86_400_000));
    let of_day = millis.rem_euclid(86_400_000);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        of_day / 3_600_000,
        of_day / 60_000 % 60,
        of_day / 1000 % 60,
        of_day % 1000
    )
}

/// The time now, as `new Date().toISOString()` writes it.
pub fn now_iso() -> String {
    iso_of(now_millis())
}

/// Sixteen random base32 digits, from the standard library's randomly keyed hasher.
fn random_digits() -> [u8; RANDOM_LENGTH] {
    let state = RandomState::new();
    let mut digits = [0; RANDOM_LENGTH];
    for (i, chunk) in digits.chunks_mut(8).enumerate() {
        let mut hasher = state.build_hasher();
        hasher.write_usize(i);
        hasher.write_u64(now_millis());
        let bits = hasher.finish();
        for (j, digit) in chunk.iter_mut().enumerate() {
            *digit = u8::try_from((bits >> (j * 5)) & 31).unwrap_or(0);
        }
    }
    digits
}

/// The last id made in this process, so the next sorts after it: `createIdFactory`'s state.
static LAST: Mutex<(u64, [u8; RANDOM_LENGTH])> = Mutex::new((0, [0; RANDOM_LENGTH]));

/// `newId`: a ULID, ten digits of millisecond time and sixteen random ones, each sorting after the
/// one before in this process, even within one millisecond.
pub fn new_id() -> String {
    let mut last = LAST.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let now = now_millis();
    if now > last.0 {
        *last = (now, random_digits());
    } else if !increment(&mut last.1) {
        last.0 += 1;
        last.1 = random_digits();
    }
    let mut id = vec![0; TIME_LENGTH];
    let mut rest = last.0;
    for digit in id.iter_mut().rev() {
        *digit = ALPHABET[usize::try_from(rest % 32).unwrap_or(0)];
        rest /= 32;
    }
    id.extend(last.1.iter().map(|digit| ALPHABET[usize::from(*digit)]));
    String::from_utf8(id).expect("base32 digits are ASCII")
}

/// Adds one to the random digits in place; false when they were all ones already.
fn increment(digits: &mut [u8; RANDOM_LENGTH]) -> bool {
    for digit in digits.iter_mut().rev() {
        if *digit < 31 {
            *digit += 1;
            return true;
        }
        *digit = 0;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::{iso_of, new_id};

    #[test]
    fn times_are_written_as_to_iso_string_writes_them() {
        assert_eq!(iso_of(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_of(951_782_400_123), "2000-02-29T00:00:00.123Z");
        assert_eq!(iso_of(1_797_000_000_000), "2026-12-11T14:40:00.000Z");
    }

    #[test]
    fn ids_are_ulids_in_order() {
        let ids: Vec<String> = (0..50).map(|_| new_id()).collect();
        let pattern = regex::Regex::new("^[0-7][0-9A-HJKMNP-TV-Z]{25}$").unwrap();
        assert!(ids.iter().all(|id| pattern.is_match(id)));
        assert!(ids.windows(2).all(|pair| pair[0] < pair[1]));
    }
}
