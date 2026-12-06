//! Text helpers: one-line clipping and the money labels.

fn money(usd: f64) -> String {
    if usd < 0.005 { "$0".into() } else { format!("${usd:.2}") }
}

/// A thread's cost, saying how much a subscription covers: "$4.10", "$4.10 sub" (all on a
/// subscription login, API-equivalent), "$0.20 API + $3.90 sub".
pub(super) fn usage_money(u: &crate::protocol::ThreadUsage) -> String {
    let sub = u.subscription_usd.unwrap_or(0.0).clamp(0.0, u.cost_usd.max(0.0));
    if sub < 0.005 {
        return money(u.cost_usd);
    }
    let api = u.cost_usd - sub;
    if api < 0.005 { format!("{} sub", money(sub)) } else { format!("{} API + {} sub", money(api), money(sub)) }
}

pub(crate) fn one_line(t: &str, max: usize) -> String {
    let flat: String = t.split_whitespace().collect::<Vec<_>>().join(" ");
    clip(&flat, max)
}

pub(super) fn clip(t: &str, max: usize) -> String {
    if t.chars().count() <= max {
        return t.to_string();
    }
    let mut s: String = t.chars().take(max.saturating_sub(1)).collect();
    s.push('…');
    s
}

#[cfg(test)]
mod tests {
    #[test]
    fn thread_cost_says_what_a_subscription_covers() {
        let u =
            |cost_usd, subscription_usd| crate::protocol::ThreadUsage { cost_usd, subscription_usd: Some(subscription_usd), ..Default::default() };
        assert_eq!(super::usage_money(&u(4.1, 0.0)), "$4.10");
        assert_eq!(super::usage_money(&u(4.1, 4.1)), "$4.10 sub");
        assert_eq!(super::usage_money(&u(4.1, 3.9)), "$0.20 API + $3.90 sub");
    }

    #[test]
    fn one_line_flattens_and_clips_with_an_ellipsis() {
        let t = "a  b\n\nc ".repeat(100);
        let s = super::one_line(&t, 20);
        assert_eq!(s.chars().count(), 20);
        assert!(s.ends_with('…') && !s.contains('\n') && !s.contains("  "));
        assert_eq!(super::one_line("short  text", 20), "short text");
    }
}
