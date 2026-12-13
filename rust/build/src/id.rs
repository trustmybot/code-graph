//! Record ids, the twin of src/id.ts: ULIDs, 10 characters of millisecond time then 16 random
//! characters, all in Crockford base32. They sort as text in time order and never collide across
//! machines, so a row can be copied to another database without renumbering.
use std::sync::{LazyLock, Mutex};

const ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const TIME_LENGTH: usize = 10;
const RANDOM_LENGTH: usize = 16;
const MAX_TIME: i64 = (1 << 48) - 1;

/// How many characters an id has.
pub const ID_LENGTH: usize = TIME_LENGTH + RANDOM_LENGTH;

fn digit_of(char: u8) -> Option<u8> {
    ALPHABET.iter().position(|&a| a == char).map(|d| d as u8)
}

/// Whether `value` is an id: `isId`.
pub fn is_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == ID_LENGTH
        && (b'0'..=b'7').contains(&bytes[0])
        && bytes[1..].iter().all(|&b| digit_of(b).is_some())
}

/// The millisecond time an id was made at: `idTime`.
pub fn id_time(id: &str) -> Result<i64, String> {
    if !is_id(id) {
        return Err(format!(
            "not an id: {}",
            serde_json::to_string(id).expect("a string is JSON")
        ));
    }
    Ok(id.as_bytes()[..TIME_LENGTH].iter().fold(0, |time, &char| {
        time * 32 + i64::from(digit_of(char).unwrap_or(0))
    }))
}

fn encode_time(time: i64) -> String {
    let mut text = vec![b'0'; TIME_LENGTH];
    let mut rest = time;
    for slot in text.iter_mut().rev() {
        *slot = ALPHABET[(rest % 32) as usize];
        rest /= 32;
    }
    String::from_utf8(text).expect("the alphabet is ASCII")
}

fn random_digits() -> [u8; RANDOM_LENGTH] {
    let mut bytes = [0u8; RANDOM_LENGTH];
    getrandom::fill(&mut bytes).expect("the system's random source");
    // 256 is a multiple of 32, so masking each byte keeps the digits uniform.
    bytes.map(|byte| byte & 31)
}

/// Adds one to the random part in place; false when it was already all ones.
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

/// An id generator that is monotonic: each id sorts after the one before, even within one
/// millisecond or when the clock steps back: `createIdFactory`.
pub struct IdFactory {
    clock: Box<dyn FnMut() -> i64 + Send>,
    last_id: String,
    last_time: i64,
    last_digits: [u8; RANDOM_LENGTH],
}

impl IdFactory {
    /// A generator reading the time from `clock`, in milliseconds since the Unix epoch.
    pub fn new(clock: impl FnMut() -> i64 + Send + 'static) -> IdFactory {
        IdFactory {
            clock: Box::new(clock),
            last_id: String::new(),
            last_time: -1,
            last_digits: [0; RANDOM_LENGTH],
        }
    }

    /// The next id; a `floor` id, such as the newest id already stored, makes it sort after that
    /// one too. Fails on a floor that is no id, and past the year 10889.
    pub fn next(&mut self, floor: Option<&str>) -> Result<String, String> {
        if let Some(floor) = floor
            && floor > self.last_id.as_str()
        {
            self.last_time = id_time(floor)?;
            for (digit, char) in self
                .last_digits
                .iter_mut()
                .zip(&floor.as_bytes()[TIME_LENGTH..])
            {
                *digit = digit_of(*char).unwrap_or(0);
            }
        }
        let now = (self.clock)();
        if now > self.last_time {
            self.last_time = now;
            self.last_digits = random_digits();
        } else if !increment(&mut self.last_digits) {
            self.last_time += 1;
            self.last_digits = random_digits();
        }
        if self.last_time > MAX_TIME {
            return Err("id time is past the year 10889".to_string());
        }
        let mut id = encode_time(self.last_time);
        id.extend(
            self.last_digits
                .iter()
                .map(|&d| ALPHABET[d as usize] as char),
        );
        self.last_id.clone_from(&id);
        Ok(id)
    }
}

/// The process-wide generator, shared so every graph file in one process stays monotonic: `newId`.
static PROCESS_IDS: LazyLock<Mutex<IdFactory>> =
    LazyLock::new(|| Mutex::new(IdFactory::new(crate::database::now_millis)));

/// A new id from the process-wide generator, after `floor` when given. Panics only past the year
/// 10889 or on a floor that is no id.
pub fn new_id(floor: Option<&str>) -> String {
    PROCESS_IDS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .next(floor)
        .expect("an id")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_sort_in_time_order_within_a_millisecond() {
        let mut ids = IdFactory::new(|| 1_000);
        let first = ids.next(None).unwrap();
        let second = ids.next(None).unwrap();
        assert!(is_id(&first) && is_id(&second));
        assert!(second > first);
        assert_eq!(id_time(&first).unwrap(), 1_000);
        assert_eq!(&first[..TIME_LENGTH], "00000000Z8");
    }

    #[test]
    fn a_floor_makes_the_next_id_sort_after_it() {
        let mut ids = IdFactory::new(|| 5);
        let floor = "0000000009ZZZZZZZZZZZZZZZY";
        assert_eq!(ids.next(Some(floor)).unwrap(), "0000000009ZZZZZZZZZZZZZZZZ");
        // The random part is all ones: the time moves on by one.
        let next = ids.next(None).unwrap();
        assert_eq!(id_time(&next).unwrap(), 10);
    }

    #[test]
    fn what_is_no_id_is_refused() {
        assert!(!is_id("8ZZZZZZZZZZZZZZZZZZZZZZZZZ"));
        assert!(!is_id("0000000000000000000000000I"));
        assert!(!is_id("000"));
        assert_eq!(id_time("nope").unwrap_err(), r#"not an id: "nope""#);
        let mut ids = IdFactory::new(|| MAX_TIME + 1);
        assert_eq!(
            ids.next(None).unwrap_err(),
            "id time is past the year 10889"
        );
    }
}
