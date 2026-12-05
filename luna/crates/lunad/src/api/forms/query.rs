//! Searching and filtering a form's answers, shared by the Responses list
//! and the CSV and XLSX exports so a filtered export holds exactly the rows
//! on screen. Filters use the same operators as form logic (see `logic.rs`).
//!
//! Wire format, from the query string:
//!
//! - `q=text`: keep answers where any answer (or the response id) contains
//!   the text, ignoring case.
//! - `filter=questionId:op:text`, repeatable: keep answers where every filter
//!   holds. The question id is percent-encoded by the client and ends at the
//!   first colon; the operator ends at the second; everything after that is
//!   the text, colons included.
//! - `from=YYYY-MM-DD` and `to=YYYY-MM-DD`: keep answers sent on or between
//!   those days, on the server's clock.

use serde_json::{Value, json};

use super::logic::{day_number, evaluate_condition};
use super::store::StoredResponse;

/// Most filters one request may carry.
const MAX_FILTERS: usize = 20;
/// Longest search or filter text, in characters.
const MAX_TEXT_CHARS: usize = 1000;

/// One `filter=` entry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Filter {
    pub question_id: String,
    pub op: String,
    pub text: String,
}

/// The search, filters and date range of one request.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AnswerQuery {
    pub text: String,
    pub filters: Vec<Filter>,
    pub from: Option<String>,
    pub to: Option<String>,
}

/// Decode `%XX` escapes. Anything malformed is kept as written.
fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let Some(byte) = std::str::from_utf8(&bytes[i + 1..i + 3])
                .ok()
                .and_then(|hex| u8::from_str_radix(hex, 16).ok())
        {
            out.push(byte);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Split `questionId:op:text` on its first two colons only.
fn parse_filter(raw: &str) -> Option<Filter> {
    let mut parts = raw.splitn(3, ':');
    let question_id = percent_decode(parts.next()?);
    let op = parts.next()?.to_string();
    let text = parts.next().unwrap_or("").to_string();
    if question_id.is_empty() || op.is_empty() || text.chars().count() > MAX_TEXT_CHARS {
        return None;
    }
    Some(Filter {
        question_id,
        op,
        text,
    })
}

fn valid_day(value: &str) -> Option<String> {
    let day = value.trim();
    day_number(day).map(|_| day.to_string())
}

impl AnswerQuery {
    /// Read the query from decoded `key=value` pairs. Unknown keys, filters
    /// without a question or operator, and dates that are not real days are
    /// ignored.
    pub fn from_pairs(pairs: &[(String, String)]) -> Self {
        let mut query = AnswerQuery::default();
        for (key, value) in pairs {
            match key.as_str() {
                "q" => {
                    let text: String = value.trim().chars().take(MAX_TEXT_CHARS).collect();
                    query.text = text;
                }
                "filter" if query.filters.len() < MAX_FILTERS => {
                    if let Some(filter) = parse_filter(value) {
                        query.filters.push(filter);
                    }
                }
                "from" => query.from = valid_day(value),
                "to" => query.to = valid_day(value),
                _ => {}
            }
        }
        query
    }

    /// True when the request narrows nothing.
    pub fn is_empty(&self) -> bool {
        self.text.is_empty() && self.filters.is_empty() && self.from.is_none() && self.to.is_none()
    }

    /// Does this response pass every part of the query? `today` is the
    /// server's `YYYY-MM-DD`, for the "within N days" operator.
    pub fn matches(&self, rec: &StoredResponse, today: &str) -> bool {
        if self.from.is_some() || self.to.is_some() {
            let sent = super::local_ymd(rec.sent_at);
            if self
                .from
                .as_deref()
                .is_some_and(|from| sent.as_str() < from)
                || self.to.as_deref().is_some_and(|to| sent.as_str() > to)
            {
                return false;
            }
        }
        for filter in &self.filters {
            let condition = json!({ "type": "condition", "op": filter.op, "value": filter.text });
            if !evaluate_condition(
                &condition,
                rec.answers.get(&filter.question_id),
                None,
                today,
            ) {
                return false;
            }
        }
        if self.text.is_empty() {
            return true;
        }
        let needle = self.text.to_lowercase();
        rec.id.to_lowercase().contains(&needle)
            || rec.answers.values().any(|v| {
                super::csv_value(&Value::Null, Some(v))
                    .to_lowercase()
                    .contains(&needle)
            })
    }
}

/// Keep only the matching responses, in order.
pub fn retain_matching(
    rows: Vec<StoredResponse>,
    query: &AnswerQuery,
    today: &str,
) -> Vec<StoredResponse> {
    if query.is_empty() {
        return rows;
    }
    rows.into_iter()
        .filter(|rec| query.matches(rec, today))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn record(id: &str, sent_at: i64, answers: Value) -> StoredResponse {
        StoredResponse {
            id: id.to_string(),
            edit_hash: String::new(),
            sent_at,
            changed_at: sent_at,
            answers: answers.as_object().cloned().unwrap_or_default(),
            payment_id: None,
        }
    }

    fn pairs(items: &[(&str, &str)]) -> Vec<(String, String)> {
        items
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn a_filter_splits_on_the_first_two_colons_only() {
        let query = AnswerQuery::from_pairs(&pairs(&[("filter", "q_1:contains:10:30 at gate")]));
        assert_eq!(
            query.filters,
            vec![Filter {
                question_id: "q_1".into(),
                op: "contains".into(),
                text: "10:30 at gate".into()
            }]
        );
        // A question id with a colon is percent-encoded by the client.
        let query = AnswerQuery::from_pairs(&pairs(&[("filter", "a%3Ab:equals:x")]));
        assert_eq!(query.filters[0].question_id, "a:b");
        assert_eq!(query.filters[0].text, "x");
    }

    #[test]
    fn incomplete_filters_and_bad_dates_are_ignored() {
        let query = AnswerQuery::from_pairs(&pairs(&[
            ("filter", "q_1"),
            ("filter", ":equals:x"),
            ("from", "2026-02-30"),
            ("to", "2026-03-01"),
            ("page", "9"),
        ]));
        assert!(query.filters.is_empty());
        assert_eq!(query.from, None);
        assert_eq!(query.to.as_deref(), Some("2026-03-01"));
    }

    #[test]
    fn filters_search_and_dates_narrow_the_rows() {
        let rows = vec![
            record(
                "r_a",
                1_700_000_000,
                json!({ "q_1": "Yes", "q_2": "Ada Lovelace" }),
            ),
            record(
                "r_b",
                1_700_000_000,
                json!({ "q_1": "No", "q_2": "Grace Hopper" }),
            ),
        ];
        let by_answer = AnswerQuery::from_pairs(&pairs(&[("filter", "q_1:equals:yes")]));
        let kept = retain_matching(rows.clone(), &by_answer, "2026-11-29");
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].id, "r_a");

        let search = AnswerQuery::from_pairs(&pairs(&[("q", "hopper")]));
        let kept = retain_matching(rows.clone(), &search, "2026-11-29");
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].id, "r_b");

        let none = AnswerQuery::from_pairs(&pairs(&[("from", "2999-01-01")]));
        assert!(retain_matching(rows.clone(), &none, "2026-11-29").is_empty());

        let all = AnswerQuery::default();
        assert_eq!(retain_matching(rows, &all, "2026-11-29").len(), 2);
    }
}
