//! Numbers as JavaScript's `Math` handles them, where a lookup's answer shows the result: a NaN
//! carries through `Math.max` and `Math.min`, and `+0` wins over `-0`, unlike Rust's `f64::max`.

/// `Math.max(a, b)`.
pub fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a == b {
        // Equal only as -0 and +0 when their signs differ: Math.max gives +0.
        if a.is_sign_negative() && b.is_sign_negative() {
            a
        } else {
            a.abs()
        }
    } else if a > b {
        a
    } else {
        b
    }
}

/// `Math.min(a, b)`.
pub fn js_min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a == b {
        // Equal only as -0 and +0 when their signs differ: Math.min gives -0.
        if a.is_sign_negative() || b.is_sign_negative() {
            -a.abs()
        } else {
            a
        }
    } else if a < b {
        a
    } else {
        b
    }
}

/// `Math.min(Math.max(value, low), high)`: a page's limit clamped as the TypeScript lookups clamp it.
pub fn js_clamp(value: f64, low: f64, high: f64) -> f64 {
    js_min(js_max(value, low), high)
}

#[cfg(test)]
mod tests {
    use super::{js_clamp, js_max, js_min};

    #[test]
    fn nan_carries_through() {
        assert!(js_max(f64::NAN, 1.0).is_nan());
        assert!(js_min(1.0, f64::NAN).is_nan());
        assert!(js_clamp(f64::NAN, 1.0, 100.0).is_nan());
    }

    #[test]
    fn positive_zero_wins_max_and_negative_zero_wins_min() {
        assert!(js_max(-0.0, 0.0).is_sign_positive());
        assert!(js_max(0.0, -0.0).is_sign_positive());
        assert!(js_max(-0.0, -0.0).is_sign_negative());
        assert!(js_min(0.0, -0.0).is_sign_negative());
        assert!(js_min(0.0, 0.0).is_sign_positive());
    }

    #[test]
    fn clamps_into_the_range() {
        assert_eq!(js_clamp(0.0, 1.0, 100.0), 1.0);
        assert_eq!(js_clamp(500.0, 1.0, 100.0), 100.0);
        assert_eq!(js_clamp(7.5, 1.0, 100.0), 7.5);
    }
}
