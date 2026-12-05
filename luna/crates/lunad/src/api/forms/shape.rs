//! What a stored answer must look like for each question type. This mirrors
//! `luna/web/src/lib/formAnswerShape.js`: the same type gets the same accept
//! and reject decision in the browser and here, so a respondent sees a
//! problem before sending, and a hand-made request cannot store a shape the
//! form never asked for. Every error is one plain sentence.
//!
//! An absent answer is not checked here; whether a question must be
//! answered is decided by the caller.

use serde_json::Value;

use super::logic::day_number;

const PHONE_MIN: usize = 5;
const PHONE_MAX: usize = 20;
const BARCODE_MAX: usize = 512;
const SIGNATURE_EXT: &str = ".png";

const SHAPE: &str = "Answer this question in the form it asks for.";
const BOOL: &str = "Answer yes or no.";
const DATE: &str = "Enter a date like 2026-03-14.";

/// A Stripe payment id as Stripe writes it: `pi_` then letters, digits or
/// underscores (`^pi_[A-Za-z0-9_]+$`). The browser never checks it: its
/// payment input only ever holds an id Stripe handed back.
pub fn payment_id_ok(text: &str) -> bool {
    text.strip_prefix("pi_").is_some_and(|rest| {
        !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    })
}

/// Largest payment Stripe takes, in the currency's smallest unit.
pub const MAX_AMOUNT_MINOR: i64 = 99_999_999;

/// Digits after the decimal point for a payment currency, or `None` for one
/// Luna does not take. Amounts are whole numbers of the smallest unit, never
/// floats. Mirrors `CURRENCY_EXPONENTS` in `web/src/lib/formCurrency.js`;
/// both carry a test with the same list, so change them together.
pub fn currency_exponent(code: &str) -> Option<u32> {
    match code.to_ascii_lowercase().as_str() {
        "usd" | "eur" | "gbp" | "cad" | "aud" | "chf" => Some(2),
        "jpy" => Some(0),
        _ => None,
    }
}

/// Smallest charge Stripe accepts, in the currency's smallest unit. Mirrors
/// `MIN_AMOUNT_MINOR` in `web/src/lib/formCurrency.js`; change them together.
pub fn min_amount_minor(code: &str) -> Option<i64> {
    match code.to_ascii_lowercase().as_str() {
        "gbp" => Some(30),
        "usd" | "eur" | "cad" | "aud" | "chf" | "jpy" => Some(50),
        _ => None,
    }
}

/// Whether `minor` is an amount a payment can take.
pub fn amount_minor_ok(minor: i64) -> bool {
    (1..=MAX_AMOUNT_MINOR).contains(&minor)
}

fn config_f64(question: &Value, key: &str) -> Option<f64> {
    question
        .get("config")
        .and_then(|c| c.get(key))
        .and_then(|v| v.as_f64())
        .filter(|n| n.is_finite())
}

fn config_flag(question: &Value, key: &str) -> bool {
    question
        .get("config")
        .and_then(|c| c.get(key))
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
}

/// A list the builder writes (matrix rows and columns, ranking options), the
/// way the respondent sees it: blank labels dropped and repeats kept once, in
/// order. Mirrors `cleanList` in `web/src/lib/formAnswerShape.js`.
pub(super) fn config_list<'a>(question: &'a Value, key: &str) -> Vec<&'a str> {
    let mut seen = std::collections::HashSet::new();
    question
        .get("config")
        .and_then(|c| c.get(key))
        .and_then(|v| v.as_array())
        .map(|list| {
            list.iter()
                .filter_map(|v| v.as_str())
                .filter(|label| !label.trim().is_empty() && seen.insert(*label))
                .collect()
        })
        .unwrap_or_default()
}

fn is_whole(value: &Value) -> Option<f64> {
    let n = value.as_f64()?;
    (n.is_finite() && n.fract() == 0.0).then_some(n)
}

/// Does `text` fit `mask`? `9` is a digit, `a` a letter, `*` a letter or
/// digit; any other character must appear exactly as written.
pub fn mask_matches(mask: &str, text: &str) -> bool {
    let mut input = text.chars();
    for slot in mask.chars() {
        let Some(ch) = input.next() else {
            return false;
        };
        let fits = match slot {
            '9' => ch.is_ascii_digit(),
            'a' => ch.is_alphabetic(),
            '*' => ch.is_alphabetic() || ch.is_ascii_digit(),
            literal => ch == literal,
        };
        if !fits {
            return false;
        }
    }
    input.next().is_none()
}

/// The mask with each slot shown as a sample character, for the hint.
fn mask_sample(mask: &str) -> String {
    mask.chars()
        .map(|slot| match slot {
            '9' => '0',
            'a' | '*' => 'A',
            literal => literal,
        })
        .collect()
}

/// Length and mask checks shared by the text-like types.
fn length_and_mask(question: &Value, text: &str) -> Option<String> {
    if let Some(max) = config_f64(question, "maxLength")
        && max > 0.0
        && text.chars().count() as f64 > max
    {
        return Some(format!("Keep it to {max} characters or fewer."));
    }
    let mask = question
        .get("config")
        .and_then(|c| c.get("mask"))
        .and_then(|m| m.as_str())
        .filter(|m| !m.is_empty())?;
    (!mask_matches(mask, text)).then(|| format!("Enter it in this format: {}.", mask_sample(mask)))
}

fn text_rule(
    question: &Value,
    value: &Value,
    extra: impl Fn(&str) -> Option<String>,
) -> Option<String> {
    let Some(text) = value.as_str() else {
        return Some(SHAPE.into());
    };
    extra(text).or_else(|| length_and_mask(question, text))
}

/// Mirrors `urlOk` in `formAnswerShape.js`: surrounding spaces are ignored and
/// the scheme is not case-sensitive (phone keyboards capitalise).
pub(super) fn url_ok(text: &str) -> bool {
    let text = text.trim();
    let rest = [("https://", 8usize), ("http://", 7)]
        .iter()
        .find_map(|(scheme, len)| {
            text.get(..*len)
                .filter(|head| head.eq_ignore_ascii_case(scheme))
                .map(|_| &text[*len..])
        });
    let Some(rest) = rest else {
        return false;
    };
    if text.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return false;
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = authority.rsplit('@').next().unwrap_or("");
    let host = host.rsplit_once(':').map_or(host, |(h, port)| {
        if port.bytes().all(|b| b.is_ascii_digit()) {
            h
        } else {
            host
        }
    });
    !host.is_empty()
}

fn time_ok(text: &str) -> bool {
    let b = text.as_bytes();
    b.len() == 5
        && b[2] == b':'
        && [0usize, 1, 3, 4].iter().all(|i| b[*i].is_ascii_digit())
        && text[0..2].parse::<u8>().is_ok_and(|h| h < 24)
        && text[3..5].parse::<u8>().is_ok_and(|m| m < 60)
}

/// The day of a date answer. A question with `includeTime` also takes
/// `YYYY-MM-DDTHH:MM`; the time part is checked by [`date_problem`]. Mirrors
/// `splitDateAnswer` in `formAnswerShape.js`.
fn split_date<'a>(question: &Value, text: &'a str) -> (&'a str, Option<&'a str>) {
    if config_flag(question, "includeTime")
        && let Some((day, time)) = text.split_once('T')
    {
        return (day, Some(time));
    }
    (text, None)
}

fn date_problem(question: &Value, value: &Value) -> Option<String> {
    let Some(text) = value.as_str() else {
        return Some(DATE.into());
    };
    let (day, time) = split_date(question, text);
    if day_number(day).is_none() {
        return Some(DATE.into());
    }
    time.is_some_and(|t| !time_ok(t))
        .then(|| "Enter a time in 24-hour form, like 09:30 or 18:05.".to_string())
}

/// Whether `ymd` (a real `YYYY-MM-DD` day) is allowed by the question's
/// `noPast` / `noFuture` options, given `today` on the server's clock.
pub(super) fn date_in_window(question: &Value, ymd: &str, today: &str) -> bool {
    !(config_flag(question, "noPast") && ymd < today)
        && !(config_flag(question, "noFuture") && ymd > today)
}

/// Check one non-empty answer, window rules aside: this is the shape of the
/// answer only. Returns `None` when this module has no rule for the type (the
/// caller's own rules, or the newer-type fallback, apply), `Some(None)` when
/// the answer is fine, and `Some(Some(sentence))` when it must change.
/// `name_ok` says whether an upload name is one this answer may claim.
pub fn shape_ok(
    qtype: &str,
    question: &Value,
    value: &Value,
    name_ok: &dyn Fn(&str) -> bool,
) -> Option<Option<String>> {
    let attachable = |name: &str| name_ok(name);
    let result = match qtype {
        "short_text" | "long_text" | "password" => text_rule(question, value, |_| None),
        "phone" => text_rule(question, value, |text| {
            if !text
                .chars()
                .all(|c| c.is_ascii_digit() || " +-().".contains(c))
            {
                return Some(
                    "Use only digits, spaces, and the symbols + - ( ) . in a phone number.".into(),
                );
            }
            let count = text.chars().count();
            (!(PHONE_MIN..=PHONE_MAX).contains(&count)).then(|| {
                format!("Enter a phone number between {PHONE_MIN} and {PHONE_MAX} characters.")
            })
        }),
        "url" => text_rule(question, value, |text| {
            (!url_ok(text))
                .then(|| "Enter a valid web address starting with http:// or https://.".into())
        }),
        "barcode" => text_rule(question, value, |text| {
            let count = text.chars().count();
            (!(1..=BARCODE_MAX).contains(&count))
                .then(|| format!("Enter a barcode between 1 and {BARCODE_MAX} characters."))
        }),
        "agree" | "toggle" => (!value.is_boolean()).then(|| BOOL.to_string()),
        "rating" => {
            let max = config_f64(question, "max")
                .filter(|m| *m != 0.0)
                .unwrap_or(5.0);
            match is_whole(value) {
                Some(n) if (1.0..=max).contains(&n) => None,
                _ => Some(format!("Pick a rating from 1 to {max}.")),
            }
        }
        "scale" => {
            let min = config_f64(question, "min").unwrap_or(1.0);
            let max = config_f64(question, "max").unwrap_or(5.0);
            match is_whole(value) {
                Some(n) if (min..=max).contains(&n) => None,
                _ => Some(format!("Pick a whole number from {min} to {max}.")),
            }
        }
        "slider" => {
            let min = config_f64(question, "min").unwrap_or(0.0);
            let max = config_f64(question, "max").unwrap_or(100.0);
            match value.as_f64().filter(|n| n.is_finite()) {
                Some(n) if (min..=max).contains(&n) => match config_f64(question, "step") {
                    Some(step) if step > 0.0 => {
                        let steps = (n - min) / step;
                        ((steps - steps.round()).abs() > 1e-9).then(|| {
                            format!("Pick a number that moves in steps of {step} from {min}.")
                        })
                    }
                    _ => None,
                },
                _ => Some(format!("Pick a number from {min} to {max}.")),
            }
        }
        "time" => (!value.as_str().is_some_and(time_ok))
            .then(|| "Enter a time in 24-hour form, like 09:30 or 18:05.".to_string()),
        "date" => date_problem(question, value),
        "date_range" => match value.as_object() {
            None => Some(SHAPE.into()),
            Some(range) => {
                let day = |key: &str| {
                    range
                        .get(key)
                        .and_then(|v| v.as_str())
                        .filter(|d| day_number(d).is_some())
                };
                match (day("start"), day("end")) {
                    (Some(start), Some(end)) if start > end => {
                        Some("The end date must be the same as or after the start date.".into())
                    }
                    (Some(_), Some(_)) => None,
                    _ => Some("Enter both a start date and an end date.".into()),
                }
            }
        },
        "matrix" => matrix_problem(question, value),
        "ranking" => ranking_problem(question, value),
        "multi_file" => match value.as_array() {
            Some(items) if items.iter().all(|i| i.is_string()) => {
                let names: Vec<&str> = items.iter().filter_map(|i| i.as_str()).collect();
                let unique: std::collections::HashSet<&&str> = names.iter().collect();
                // Same rule as the browser: only a positive limit counts.
                let max = config_f64(question, "maxFiles").filter(|m| *m > 0.0);
                match max {
                    Some(max) if names.len() as f64 > max => {
                        Some(format!("Attach no more than {max} files."))
                    }
                    _ if unique.len() != names.len() => {
                        Some("Each file can be attached only once.".into())
                    }
                    _ if !names.iter().all(|n| attachable(n)) => {
                        Some("Attach the files again.".into())
                    }
                    _ => None,
                }
            }
            _ => Some(SHAPE.into()),
        },
        "signature" => match value.as_str() {
            Some(name) if name.ends_with(SIGNATURE_EXT) && attachable(name) => None,
            Some(name) if !name.ends_with(SIGNATURE_EXT) => {
                Some("The signature must be a PNG image.".into())
            }
            _ => Some("Draw the signature again.".into()),
        },
        // A payment answer is a Stripe payment id. Only its shape is checked
        // here; lunad fetches the payment from Stripe itself before saving, so
        // a made-up id is never stored as proof of payment.
        "payment" => (!value.as_str().is_some_and(payment_id_ok))
            .then(|| "Pay again before sending.".to_string()),
        _ => return None,
    };
    Some(result)
}

/// [`shape_ok`] plus the date window, for callers that hold `today` and the
/// attach check. `today` is `YYYY-MM-DD` on the server's clock.
/// `can_attach` says whether a named upload may be claimed by this answer.
pub fn check(
    question: &Value,
    qtype: &str,
    value: &Value,
    today: &str,
    can_attach: Option<&dyn Fn(&str) -> bool>,
) -> Option<Option<String>> {
    let name_ok = |name: &str| super::upload_name_ok(name) && can_attach.is_none_or(|ok| ok(name));
    let result = shape_ok(qtype, question, value, &name_ok)?;
    if result.is_some() {
        return Some(result);
    }
    let days: Vec<&str> = match qtype {
        "date" => value
            .as_str()
            .map(|text| split_date(question, text).0)
            .into_iter()
            .collect(),
        "date_range" => ["start", "end"]
            .iter()
            .filter_map(|k| value.get(*k).and_then(|v| v.as_str()))
            .collect(),
        _ => return Some(None),
    };
    for day in days {
        if !date_in_window(question, day, today) {
            return Some(Some(if config_flag(question, "noPast") && day < today {
                "Pick today or a later date.".into()
            } else {
                "Pick today or an earlier date.".into()
            }));
        }
    }
    Some(None)
}

fn matrix_problem(question: &Value, value: &Value) -> Option<String> {
    let Some(picked) = value.as_object() else {
        return Some(SHAPE.into());
    };
    let rows: std::collections::HashSet<&str> = config_list(question, "rows").into_iter().collect();
    let columns = config_list(question, "columns");
    if picked.len() != rows.len() || picked.keys().any(|k| !rows.contains(k.as_str())) {
        return Some("Answer each row once, and only the rows this question lists.".into());
    }
    let all_listed = picked
        .values()
        .all(|v| v.as_str().is_some_and(|c| columns.contains(&c)));
    (!all_listed).then(|| "Pick one of the listed columns for each row.".into())
}

fn ranking_problem(question: &Value, value: &Value) -> Option<String> {
    let Some(items) = value.as_array() else {
        return Some(SHAPE.into());
    };
    let message = || Some("Put every option in order, once each.".to_string());
    let options = config_list(question, "options");
    if items.len() != options.len() {
        return message();
    }
    // `options` has no repeats, so each pick must be a listed option used once.
    let mut remaining: std::collections::HashSet<&str> = options.into_iter().collect();
    for item in items {
        if !item.as_str().is_some_and(|s| remaining.remove(s)) {
            return message();
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn problem(question: Value, value: Value) -> Option<String> {
        let qtype = question["type"].as_str().unwrap().to_string();
        check(&question, &qtype, &value, "2026-11-29", None).expect("type has a rule")
    }

    #[test]
    fn text_types_check_length_and_mask() {
        let q = json!({ "type": "short_text", "config": { "maxLength": 3, "mask": "99-9" } });
        assert!(
            problem(q.clone(), json!("12-3"))
                .unwrap()
                .contains("3 characters")
        );
        let q = json!({ "type": "short_text", "config": { "mask": "99-9" } });
        assert_eq!(problem(q.clone(), json!("12-3")), None);
        assert!(problem(q, json!("1a-3")).unwrap().contains("00-0"));
        assert!(problem(json!({ "type": "short_text" }), json!(5)).is_some());
    }

    #[test]
    fn phone_url_time_and_barcode() {
        assert_eq!(
            problem(json!({ "type": "phone" }), json!("+1 (555) 010-9999")),
            None
        );
        assert!(problem(json!({ "type": "phone" }), json!("call me")).is_some());
        assert!(problem(json!({ "type": "phone" }), json!("12")).is_some());
        assert_eq!(
            problem(json!({ "type": "url" }), json!("https://example.com/a?b=1")),
            None
        );
        assert!(problem(json!({ "type": "url" }), json!("example.com")).is_some());
        assert!(problem(json!({ "type": "url" }), json!("https://")).is_some());
        assert_eq!(problem(json!({ "type": "time" }), json!("09:30")), None);
        assert!(problem(json!({ "type": "time" }), json!("24:00")).is_some());
        assert_eq!(problem(json!({ "type": "barcode" }), json!("123")), None);
    }

    #[test]
    fn numbers_ratings_and_sliders() {
        assert_eq!(problem(json!({ "type": "rating" }), json!(5)), None);
        assert!(problem(json!({ "type": "rating" }), json!(6)).is_some());
        assert!(problem(json!({ "type": "rating" }), json!(2.5)).is_some());
        // A scale or rating with no config uses the same 1 to 5 the form builder shows.
        assert_eq!(problem(json!({ "type": "scale" }), json!(5)), None);
        assert!(problem(json!({ "type": "scale" }), json!(6)).is_some());
        assert!(problem(json!({ "type": "scale" }), json!(0)).is_some());
        assert_eq!(
            problem(
                json!({ "type": "rating", "config": { "max": 0 } }),
                json!(5)
            ),
            None
        );
        assert!(
            problem(
                json!({ "type": "rating", "config": { "max": 0 } }),
                json!(6)
            )
            .is_some()
        );
        let scale = json!({ "type": "scale", "config": { "min": 0, "max": 10 } });
        assert_eq!(problem(scale.clone(), json!(0)), None);
        assert!(problem(scale, json!(11)).is_some());
        let slider = json!({ "type": "slider", "config": { "min": 0, "max": 100, "step": 5 } });
        assert_eq!(problem(slider.clone(), json!(15)), None);
        assert!(problem(slider, json!(16)).is_some());
        assert!(problem(json!({ "type": "agree" }), json!("yes")).is_some());
        assert_eq!(problem(json!({ "type": "toggle" }), json!(true)), None);
    }

    #[test]
    fn dates_and_ranges() {
        assert_eq!(
            problem(json!({ "type": "date" }), json!("2026-03-14")),
            None
        );
        assert!(problem(json!({ "type": "date" }), json!("2026-02-30")).is_some());
        let past = json!({ "type": "date", "config": { "noPast": true } });
        assert!(problem(past, json!("2026-11-28")).is_some());
        let future = json!({ "type": "date", "config": { "noFuture": true } });
        assert!(problem(future, json!("2026-11-30")).is_some());
        let range = json!({ "type": "date_range" });
        assert_eq!(
            problem(
                range.clone(),
                json!({ "start": "2026-01-01", "end": "2026-01-02" })
            ),
            None
        );
        assert!(
            problem(
                range.clone(),
                json!({ "start": "2026-01-03", "end": "2026-01-02" })
            )
            .is_some()
        );
        assert!(problem(range, json!({ "start": "2026-01-03" })).is_some());
    }

    #[test]
    fn urls_are_trimmed_and_case_insensitive() {
        let url = json!({ "type": "url" });
        for good in [
            "HTTP://Example.com",
            " https://x.com ",
            "Https://x.com:8080/a",
            "http://u@h/",
        ] {
            assert_eq!(problem(url.clone(), json!(good)), None, "{good}");
        }
        for bad in [
            "http:example.com",
            "https://",
            "ftp://x.com",
            "https://a b.com",
            "http://:80",
        ] {
            assert!(problem(url.clone(), json!(bad)).is_some(), "{bad}");
        }
    }

    #[test]
    fn dates_with_time_take_a_stamp_only_when_asked() {
        let stamped = json!({ "type": "date", "config": { "includeTime": true } });
        assert_eq!(problem(stamped.clone(), json!("2026-03-14T09:30")), None);
        assert_eq!(problem(stamped.clone(), json!("2026-03-14")), None);
        assert!(
            problem(stamped.clone(), json!("2026-03-14T24:00"))
                .unwrap()
                .contains("time")
        );
        assert!(
            problem(stamped, json!("2026-02-30T09:30"))
                .unwrap()
                .contains("date")
        );
        assert!(problem(json!({ "type": "date" }), json!("2026-03-14T09:30")).is_some());
        let past = json!({ "type": "date", "config": { "includeTime": true, "noPast": true } });
        assert!(problem(past.clone(), json!("2026-11-28T23:59")).is_some());
        assert_eq!(problem(past, json!("2026-11-29T00:00")), None);
    }

    #[test]
    fn matrix_and_ranking_ignore_blank_and_repeated_labels() {
        let matrix = json!({ "type": "matrix", "config": { "rows": ["A", "", "A", "B"], "columns": ["x", " "] } });
        assert_eq!(problem(matrix.clone(), json!({ "A": "x", "B": "x" })), None);
        assert!(problem(matrix, json!({ "A": "x", "B": " " })).is_some());
        let ranking = json!({ "type": "ranking", "config": { "options": ["a", "a", " ", "b"] } });
        assert_eq!(problem(ranking.clone(), json!(["b", "a"])), None);
        assert!(problem(ranking, json!(["a", "a"])).is_some());
    }

    #[test]
    fn matrix_and_ranking() {
        let matrix =
            json!({ "type": "matrix", "config": { "rows": ["A", "B"], "columns": ["x", "y"] } });
        assert_eq!(problem(matrix.clone(), json!({ "A": "x", "B": "y" })), None);
        assert!(problem(matrix.clone(), json!({ "A": "x" })).is_some());
        assert!(problem(matrix, json!({ "A": "x", "B": "z" })).is_some());
        let ranking = json!({ "type": "ranking", "config": { "options": ["a", "b"] } });
        assert_eq!(problem(ranking.clone(), json!(["b", "a"])), None);
        assert!(problem(ranking.clone(), json!(["a", "a"])).is_some());
        assert!(problem(ranking, json!(["a"])).is_some());
    }

    #[test]
    fn signature_and_multi_file_need_server_named_uploads() {
        let sig = json!({ "type": "signature" });
        assert_eq!(problem(sig.clone(), json!("0123456789abcdef.png")), None);
        assert!(
            problem(sig.clone(), json!("0123456789abcdef.jpg"))
                .unwrap()
                .contains("PNG")
        );
        assert!(problem(sig, json!("../etc/passwd.png")).is_some());
        // No limit set (or a nonsense one) means no count limit, like the browser.
        let six: Vec<String> = (0..6).map(|i| format!("{i:016x}.png")).collect();
        for config in [
            json!({}),
            json!({ "maxFiles": null }),
            json!({ "maxFiles": -1 }),
        ] {
            let any = json!({ "type": "multi_file", "config": config });
            assert_eq!(problem(any, json!(six)), None);
        }
        let files = json!({ "type": "multi_file", "config": { "maxFiles": 2 } });
        assert_eq!(
            problem(
                files.clone(),
                json!(["0123456789abcdef.png", "fedcba9876543210.pdf"])
            ),
            None
        );
        assert!(
            problem(
                files.clone(),
                json!(["0123456789abcdef.png", "0123456789abcdef.png"])
            )
            .is_some()
        );
        assert!(
            problem(
                files,
                json!([
                    "0123456789abcdef.png",
                    "fedcba9876543210.pdf",
                    "aaaaaaaaaaaaaaaa.png"
                ])
            )
            .is_some()
        );
    }

    #[test]
    fn currency_exponents_match_the_browser_table() {
        // Keep in step with CURRENCY_EXPONENTS in web/src/lib/formCurrency.js.
        for code in ["usd", "eur", "gbp", "cad", "aud", "chf"] {
            assert_eq!(currency_exponent(code), Some(2), "{code}");
        }
        assert_eq!(currency_exponent("JPY"), Some(0));
        assert_eq!(currency_exponent("xyz"), None);
        assert_eq!(currency_exponent(""), None);
    }

    #[test]
    fn payment_amounts_are_whole_positive_and_capped() {
        assert!(amount_minor_ok(1));
        assert!(amount_minor_ok(MAX_AMOUNT_MINOR));
        assert!(!amount_minor_ok(0));
        assert!(!amount_minor_ok(-1));
        assert!(!amount_minor_ok(MAX_AMOUNT_MINOR + 1));
    }

    #[test]
    fn a_payment_answer_is_accepted_only_as_a_payment_id() {
        // Whether it was paid is checked with Stripe by the submit, not here.
        assert!(problem(json!({ "type": "payment" }), json!("pi_3Abc_def")).is_none());
        assert!(problem(json!({ "type": "payment" }), json!("pi_")).is_some());
        assert!(problem(json!({ "type": "payment" }), json!("cs_123")).is_some());
        assert!(problem(json!({ "type": "payment" }), json!("pi_a b")).is_some());
        assert!(problem(json!({ "type": "payment" }), json!(5)).is_some());
    }

    #[test]
    fn unknown_types_are_left_to_the_caller() {
        let q = json!({ "type": "from_the_future" });
        assert!(check(&q, "from_the_future", &json!("x"), "2026-11-29", None).is_none());
    }

    #[test]
    fn shape_ok_and_window_rules() {
        let yes = |_: &str| true;
        let no = |_: &str| false;
        let q = json!({ "type": "multi_file", "config": { "maxFiles": 5 } });
        let six: Vec<String> = (0..6).map(|i| format!("{i:016x}.png")).collect();
        assert_eq!(
            shape_ok("multi_file", &q, &json!(&six[..5]), &yes),
            Some(None)
        );
        assert!(
            shape_ok("multi_file", &q, &json!(&six), &yes)
                .unwrap()
                .is_some()
        );
        assert!(
            shape_ok("multi_file", &q, &json!(&six[..1]), &no)
                .unwrap()
                .is_some()
        );
        assert!(
            shape_ok("signature", &json!({}), &json!("a.png"), &no)
                .unwrap()
                .is_some()
        );
        assert_eq!(
            shape_ok("signature", &json!({}), &json!("a.png"), &yes),
            Some(None)
        );
        assert!(
            shape_ok("signature", &json!({}), &json!("a.jpg"), &yes)
                .unwrap()
                .is_some()
        );
        let bc = json!({});
        assert!(
            shape_ok("barcode", &bc, &json!("x".repeat(513)), &yes)
                .unwrap()
                .is_some()
        );
        assert!(
            shape_ok("barcode", &bc, &json!("x".repeat(512)), &yes)
                .unwrap()
                .is_none()
        );
        let rank = json!({ "config": { "options": ["a", " ", "b"] } });
        assert_eq!(
            shape_ok("ranking", &rank, &json!(["b", "a"]), &yes),
            Some(None)
        );
        let past = json!({ "config": { "noPast": true } });
        let future = json!({ "config": { "noFuture": true } });
        assert!(!date_in_window(&past, "2026-11-28", "2026-11-29"));
        assert!(date_in_window(&past, "2026-11-29", "2026-11-29"));
        assert!(!date_in_window(&future, "2026-11-30", "2026-11-29"));
        assert!(date_in_window(&json!({}), "2000-01-01", "2026-11-29"));
        let range = json!({ "type": "date_range", "config": { "noPast": true } });
        assert!(problem(range, json!({ "start": "2026-11-20", "end": "2026-12-01" })).is_some());
    }
}
