//! What a Messages API reply cost, from its `usage`, so a capped session
//! (`max_budget_usd`) can stop at its cap. Prices are USD per million tokens
//! from https://platform.claude.com/docs/en/about-claude/pricing (read
//! 2026-11-28). A model missing here is unpriced: the reply reports no cost,
//! and a capped session refuses to go on rather than run uncapped.

use serde_json::Value;

struct Rates {
    input: f64,
    write_5m: f64,
    write_1h: f64,
    read: f64,
    output: f64,
}

const fn rates(input: f64, write_5m: f64, write_1h: f64, read: f64, output: f64) -> Rates {
    Rates {
        input,
        write_5m,
        write_1h,
        read,
        output,
    }
}

const OPUS_4: Rates = rates(5.0, 6.25, 10.0, 0.50, 25.0);
const SONNET_4: Rates = rates(3.0, 3.75, 6.0, 0.30, 15.0);
const HAIKU_5_5: Rates = rates(0.10, 0.125, 0.20, 0.01, 0.50);
// A Haiku 5.5 request whose prompt (input, cache reads and writes) passes
// 100,000 tokens pays these on every token of it.
const HAIKU_5_5_LONG: Rates = rates(0.50, 0.625, 1.0, 0.05, 2.50);
const HAIKU_LONG_PROMPT: u64 = 100_000;

const TABLE: &[(&str, Rates)] = &[
    ("claude-fable-5-2", rates(8.0, 10.0, 16.0, 0.20, 40.0)),
    ("claude-fable-5-1", rates(10.0, 12.5, 20.0, 0.25, 50.0)),
    ("claude-fable-5", rates(10.0, 12.5, 20.0, 1.0, 50.0)),
    ("claude-opus-5-5", rates(4.0, 5.0, 8.0, 0.20, 20.0)),
    ("claude-opus-5", OPUS_4),
    ("claude-opus-4-8", OPUS_4),
    ("claude-opus-4-7", OPUS_4),
    ("claude-opus-4-6", OPUS_4),
    ("claude-opus-4-5", OPUS_4),
    ("claude-sonnet-5-5", rates(2.0, 2.5, 4.0, 0.10, 10.0)),
    ("claude-sonnet-5", rates(2.0, 2.5, 4.0, 0.20, 10.0)),
    ("claude-sonnet-4-6", SONNET_4),
    ("claude-sonnet-4-5", SONNET_4),
    ("claude-haiku-5-5", HAIKU_5_5),
    ("claude-haiku-4-5", rates(1.0, 1.25, 2.0, 0.10, 5.0)),
];

/// `inference_geo: "us"` costs 1.1x on every token category.
const US_GEO: f64 = 1.1;

/// The table entry for `model`: its id as listed, or with a date snapshot
/// suffix (`claude-haiku-4-5-20251001`). A longer id that only starts with a
/// listed one (`claude-opus-5-7` against `claude-opus-5`) is not it.
fn entry_of(model: &str) -> Option<&'static (&'static str, Rates)> {
    TABLE.iter().find(|(id, _)| {
        model.strip_prefix(id).is_some_and(|rest| {
            rest.is_empty()
                || rest
                    .strip_prefix('-')
                    .is_some_and(|date| date.len() == 8 && date.bytes().all(|b| b.is_ascii_digit()))
        })
    })
}

fn count(usage: &Value, field: &str) -> u64 {
    usage.get(field).and_then(Value::as_u64).unwrap_or(0)
}

/// One attempt's tokens as the four counts the run records.
pub(crate) fn tokens(usage: &Value) -> crate::Tokens {
    crate::Tokens {
        tokens_in: count(usage, "input_tokens"),
        tokens_out: count(usage, "output_tokens"),
        cache_read: count(usage, "cache_read_input_tokens"),
        cache_write: count(usage, "cache_creation_input_tokens"),
    }
}

/// What one attempt (`usage` of the model `model`) cost, or `None` for an
/// unpriced model.
pub(crate) fn attempt_cost(model: &str, usage: &Value) -> Option<f64> {
    let t = tokens(usage);
    let (id, listed) = entry_of(model)?;
    let rates = if *id == "claude-haiku-5-5"
        && t.tokens_in + t.cache_read + t.cache_write > HAIKU_LONG_PROMPT
    {
        &HAIKU_5_5_LONG
    } else {
        listed
    };
    // Writes are 5-minute ones unless the breakdown says otherwise; the
    // client only asks for the 5-minute cache.
    let (write_5m, write_1h) = match usage.get("cache_creation") {
        Some(split) => (
            count(split, "ephemeral_5m_input_tokens"),
            count(split, "ephemeral_1h_input_tokens"),
        ),
        None => (t.cache_write, 0),
    };
    let usd = (t.tokens_in as f64 * rates.input
        + write_5m as f64 * rates.write_5m
        + write_1h as f64 * rates.write_1h
        + t.cache_read as f64 * rates.read
        + t.tokens_out as f64 * rates.output)
        / 1_000_000.0;
    let geo = if usage.get("inference_geo").and_then(Value::as_str) == Some("us") {
        US_GEO
    } else {
        1.0
    };
    Some(usd * geo)
}

/// A reply's tokens and cost. With server-side fallback, `usage.iterations`
/// lists every attempt (a declined one included) at its own model, and the
/// top-level counts are only the last one's, so the attempts are summed.
/// Without it the reply is one attempt of `model`.
pub(crate) fn reply_usage(model: &str, usage: &Value) -> (crate::Tokens, Option<f64>) {
    let Some(attempts) = usage
        .get("iterations")
        .and_then(Value::as_array)
        .filter(|attempts| !attempts.is_empty())
    else {
        return (tokens(usage), attempt_cost(model, usage));
    };
    let mut total = crate::Tokens::default();
    let mut cost = Some(0.0);
    for attempt in attempts {
        total.add(&tokens(attempt));
        let attempt_model = attempt
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or(model);
        cost = cost
            .zip(attempt_cost(attempt_model, attempt))
            .map(|(a, b)| a + b);
    }
    (total, cost)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn close(a: f64, b: f64) -> bool {
        (a - b).abs() < 1e-9
    }

    #[test]
    fn prices_follow_the_model_and_the_cache_split() {
        let usage = json!({
            "input_tokens": 1_000_000, "output_tokens": 100_000,
            "cache_read_input_tokens": 1_000_000, "cache_creation_input_tokens": 2_000_000,
            "cache_creation": { "ephemeral_5m_input_tokens": 1_000_000, "ephemeral_1h_input_tokens": 1_000_000 },
        });
        // 4 + 0.2 + 5 + 8 + 2
        let cost = attempt_cost("claude-opus-5-5", &usage).expect("priced");
        assert!(close(cost, 19.2), "{cost}");
        let dated = attempt_cost(
            "claude-haiku-4-5-20251001",
            &json!({ "input_tokens": 1_000_000 }),
        );
        assert!(close(dated.expect("priced"), 1.0));
        assert_eq!(attempt_cost("claude-opus-5-7", &usage), None);
        assert_eq!(attempt_cost("claude-opus-5-5-preview", &usage), None);
        let long = attempt_cost("claude-haiku-5-5", &json!({ "input_tokens": 200_000 }));
        assert!(close(long.expect("priced"), 0.1));
        let geo = attempt_cost(
            "claude-sonnet-5-5",
            &json!({ "output_tokens": 1_000_000, "inference_geo": "us" }),
        );
        assert!(close(geo.expect("priced"), 11.0));
    }

    #[test]
    fn a_fallback_reply_sums_every_attempt_at_its_own_model() {
        let usage = json!({
            "input_tokens": 400, "output_tokens": 200,
            "iterations": [
                { "type": "message", "model": "claude-opus-5-5", "input_tokens": 500_000, "output_tokens": 0 },
                { "type": "fallback_message", "model": "claude-opus-5", "input_tokens": 400_000, "output_tokens": 200_000 },
            ],
        });
        let (tokens, cost) = reply_usage("claude-opus-5-5", &usage);
        assert_eq!((tokens.tokens_in, tokens.tokens_out), (900_000, 200_000));
        // 2 + 2 + 5
        assert!(close(cost.expect("priced"), 9.0));
        let unknown = json!({ "iterations": [{ "model": "claude-next", "input_tokens": 1 }] });
        assert_eq!(reply_usage("claude-opus-5-5", &unknown).1, None);
    }
}
