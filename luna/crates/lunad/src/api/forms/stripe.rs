//! A small Stripe PaymentIntent client for a form's payment question.
//!
//! Every call here blocks on `ureq`. Async callers run them under
//! `tokio::task::spawn_blocking`. Only the fields Luna needs are read from
//! Stripe's answers. Neither the key nor Stripe's raw body ever reaches an
//! error message or a `Debug` string.

// Nothing calls this module yet; the payment handlers that do come in a later change.
#![allow(dead_code)]

use std::fmt;
use std::time::Duration;

use serde_json::Value;

use super::shape::{amount_minor_ok, min_amount_minor};

const PAYMENT_INTENTS_URL: &str = "https://api.stripe.com/v1/payment_intents";
/// Whole-request ceiling. Stripe answers in well under this on a normal connection.
const API_TIMEOUT: Duration = Duration::from_secs(20);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Stripe's PaymentIntent answers are a few kilobytes. Anything larger is not one.
const MAX_BODY_BYTES: u64 = 64 * 1024;

/// Where PaymentIntents live. Tests point a key at a local stand-in server,
/// so the whole paid-submit path runs without reaching Stripe.
#[cfg(not(test))]
fn intents_url(_key: &str) -> String {
    PAYMENT_INTENTS_URL.to_string()
}

#[cfg(test)]
static TEST_INTENT_URLS: std::sync::Mutex<Vec<(String, String)>> =
    std::sync::Mutex::new(Vec::new());

#[cfg(test)]
fn intents_url(key: &str) -> String {
    let urls = TEST_INTENT_URLS.lock().unwrap_or_else(|p| p.into_inner());
    urls.iter()
        .find(|(k, _)| k == key)
        .map(|(_, url)| url.clone())
        .unwrap_or_else(|| PAYMENT_INTENTS_URL.to_string())
}

/// Sends every call made with `key` to `url` instead of Stripe. Keys are
/// unique per test, so tests running side by side never share a stand-in.
#[cfg(test)]
pub(super) fn route_key_to(key: &str, url: &str) {
    let mut urls = TEST_INTENT_URLS.lock().unwrap_or_else(|p| p.into_inner());
    urls.retain(|(k, _)| k != key);
    urls.push((key.to_string(), url.to_string()));
}

/// The parts of a Stripe PaymentIntent that Luna reads.
#[derive(Clone, PartialEq, Eq)]
pub(super) struct Intent {
    pub(super) id: String,
    pub(super) client_secret: String,
    pub(super) status: String,
    /// Amount in minor units, as Stripe counts it (cents for USD).
    pub(super) amount: i64,
    /// Lowercase three-letter currency code, as Stripe returns it.
    pub(super) currency: String,
    /// The form file id Luna stored in the intent's `metadata[form]`, if present.
    pub(super) form: Option<String>,
}

/// Keeps the client secret out of logs and debug output.
impl fmt::Debug for Intent {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Intent")
            .field("id", &self.id)
            .field("client_secret", &"<redacted>")
            .field("status", &self.status)
            .field("amount", &self.amount)
            .field("currency", &self.currency)
            .field("form", &self.form)
            .finish()
    }
}

/// Why a Stripe call failed. Each variant has one plain message for the user.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum StripeError {
    /// No answer, a timeout, or Stripe's own server errors and rate limits.
    Unreachable,
    /// Stripe rejected the key (unauthorized or forbidden).
    Refused,
    /// Stripe answered, but not with anything Luna can use.
    Unexpected,
    /// The amount is outside the range Luna takes.
    BadAmount,
    /// The payment id is not in the shape Stripe uses.
    BadPaymentId,
}

impl StripeError {
    pub(super) fn message(self) -> &'static str {
        match self {
            StripeError::Unreachable => "Luna could not reach Stripe. Try again.",
            StripeError::Refused => "Stripe refused the key saved for this form.",
            StripeError::Unexpected => "Stripe sent an answer Luna could not read. Try again.",
            StripeError::BadAmount => "That payment amount is outside the range Luna can take.",
            StripeError::BadPaymentId => "Luna couldn't find that payment.",
        }
    }
}

impl fmt::Display for StripeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.message())
    }
}

impl std::error::Error for StripeError {}

/// Why a fetched intent does not match what the form expected. Only a
/// `Paid` intent may be treated as a finished payment.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum PayCheck {
    /// Stripe has not marked the payment as succeeded.
    NotPaid,
    /// The amount Stripe took is not the form's price.
    AmountChanged,
    /// The currency Stripe took is not the form's currency.
    CurrencyChanged,
    /// The payment was made for a different form, or none.
    WrongForm,
}

impl PayCheck {
    pub(super) fn message(self) -> &'static str {
        match self {
            PayCheck::NotPaid => "Stripe has not finished taking this payment.",
            PayCheck::AmountChanged => "The payment amount does not match this form's price.",
            PayCheck::CurrencyChanged => "The payment currency does not match this form.",
            PayCheck::WrongForm => "This payment was made for a different form.",
        }
    }
}

/// Creates a PaymentIntent for one form submission. The `Idempotency-Key`
/// lets a retried request return the same intent instead of charging twice.
pub(super) fn create_intent(
    key: &str,
    amount_minor: i64,
    currency: &str,
    form_file_id: &str,
    idempotency_key: &str,
    return_url: Option<&str>,
) -> Result<Intent, StripeError> {
    check_amount(amount_minor, currency)?;
    let amount = amount_minor.to_string();
    let mut fields = vec![
        ("amount", amount.as_str()),
        ("currency", currency),
        ("automatic_payment_methods[enabled]", "true"),
        ("metadata[form]", form_file_id),
    ];
    if let Some(url) = return_url {
        fields.push(("return_url", url));
    }
    let response = ureq::post(&intents_url(key))
        .config()
        .timeout_global(Some(API_TIMEOUT))
        .timeout_connect(Some(CONNECT_TIMEOUT))
        .http_status_as_error(false)
        .build()
        .header("Authorization", format!("Bearer {key}"))
        .header("Idempotency-Key", idempotency_key)
        .send_form(fields);
    read_intent(response)
}

/// Fetches one PaymentIntent by its id. The id is checked before it goes into
/// the URL, and the answer must carry the same id that was asked for.
pub(super) fn fetch_intent(key: &str, id: &str) -> Result<Intent, StripeError> {
    if !valid_intent_id(id) {
        return Err(StripeError::BadPaymentId);
    }
    let url = format!("{}/{id}", intents_url(key));
    let response = ureq::get(&url)
        .config()
        .timeout_global(Some(API_TIMEOUT))
        .timeout_connect(Some(CONNECT_TIMEOUT))
        .http_status_as_error(false)
        .build()
        .header("Authorization", format!("Bearer {key}"))
        .call();
    let intent = read_intent(response)?;
    if intent.id != id {
        return Err(StripeError::Unexpected);
    }
    Ok(intent)
}

/// Decides whether a fetched intent is a finished payment for this form, at
/// this price. Status is checked first, so an unpaid intent always reports
/// `NotPaid`.
pub(super) fn check_intent(
    intent: &Intent,
    expect_amount: i64,
    expect_currency: &str,
    form_file_id: &str,
) -> Result<(), PayCheck> {
    if intent.status != "succeeded" {
        return Err(PayCheck::NotPaid);
    }
    if intent.amount != expect_amount {
        return Err(PayCheck::AmountChanged);
    }
    if !intent.currency.eq_ignore_ascii_case(expect_currency) {
        return Err(PayCheck::CurrencyChanged);
    }
    if intent.form.as_deref() != Some(form_file_id) {
        return Err(PayCheck::WrongForm);
    }
    Ok(())
}

fn check_amount(amount_minor: i64, currency: &str) -> Result<(), StripeError> {
    let min = min_amount_minor(currency).ok_or(StripeError::BadAmount)?;
    if amount_minor >= min && amount_minor_ok(amount_minor) {
        Ok(())
    } else {
        Err(StripeError::BadAmount)
    }
}

/// Stripe ids for intents are `pi_` followed by letters, digits or underscores.
fn valid_intent_id(id: &str) -> bool {
    id.strip_prefix("pi_").is_some_and(|rest| {
        !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    })
}

/// Maps a Stripe HTTP status to a plain error. Status codes are not logged
/// with any part of the request.
fn status_error(code: u16) -> StripeError {
    match code {
        401 | 403 => StripeError::Refused,
        429 | 500..=599 => StripeError::Unreachable,
        _ => StripeError::Unexpected,
    }
}

fn read_intent(
    result: Result<ureq::http::Response<ureq::Body>, ureq::Error>,
) -> Result<Intent, StripeError> {
    let mut response = result.map_err(|_| StripeError::Unreachable)?;
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        return Err(status_error(status));
    }
    let body = response
        .body_mut()
        .with_config()
        .limit(MAX_BODY_BYTES)
        .read_to_string()
        .map_err(|_| StripeError::Unexpected)?;
    parse_intent(&body)
}

/// Reads the fields Luna needs from a PaymentIntent JSON body. A missing or
/// wrong-typed required field is `Unexpected`; a missing `metadata.form` is `None`.
fn parse_intent(body: &str) -> Result<Intent, StripeError> {
    let value: Value = serde_json::from_str(body).map_err(|_| StripeError::Unexpected)?;
    let text = |name: &str| {
        value
            .get(name)
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or(StripeError::Unexpected)
    };
    Ok(Intent {
        id: text("id")?,
        client_secret: text("client_secret")?,
        status: text("status")?,
        amount: value
            .get("amount")
            .and_then(Value::as_i64)
            .ok_or(StripeError::Unexpected)?,
        currency: text("currency")?,
        form: value
            .get("metadata")
            .and_then(|metadata| metadata.get("form"))
            .and_then(Value::as_str)
            .map(str::to_owned),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const FORM: &str = "form-1";
    const PAID_USD: &str = r#"{
        "id": "pi_3Example0123",
        "object": "payment_intent",
        "client_secret": "pi_3Example0123_secret_abcdef",
        "status": "succeeded",
        "amount": 2500,
        "currency": "usd",
        "metadata": { "form": "form-1" }
    }"#;

    fn intent_with(status: &str, amount: i64, currency: &str, form: &str) -> Intent {
        let json = format!(
            r#"{{
                "id": "pi_3Example0123",
                "client_secret": "pi_3Example0123_secret_abcdef",
                "status": "{status}",
                "amount": {amount},
                "currency": "{currency}",
                "metadata": {{ "form": "{form}" }}
            }}"#
        );
        parse_intent(&json).expect("fixture parses")
    }

    fn paid() -> Intent {
        parse_intent(PAID_USD).expect("fixture parses")
    }

    #[test]
    fn a_matching_succeeded_intent_passes() {
        assert_eq!(check_intent(&paid(), 2500, "usd", FORM), Ok(()));
    }

    #[test]
    fn currency_is_compared_without_regard_to_case() {
        assert_eq!(check_intent(&paid(), 2500, "USD", FORM), Ok(()));
        let upper = intent_with("succeeded", 2500, "USD", FORM);
        assert_eq!(check_intent(&upper, 2500, "usd", FORM), Ok(()));
    }

    #[test]
    fn every_unfinished_status_is_not_paid() {
        for status in [
            "requires_payment_method",
            "requires_confirmation",
            "requires_action",
            "processing",
            "requires_capture",
            "canceled",
        ] {
            let intent = intent_with(status, 2500, "usd", FORM);
            assert_eq!(
                check_intent(&intent, 2500, "usd", FORM),
                Err(PayCheck::NotPaid),
                "status {status}"
            );
        }
    }

    #[test]
    fn status_is_checked_before_the_other_fields() {
        let intent = intent_with("requires_action", 100, "eur", "form-2");
        assert_eq!(
            check_intent(&intent, 2500, "usd", FORM),
            Err(PayCheck::NotPaid)
        );
    }

    #[test]
    fn a_different_amount_is_refused() {
        assert_eq!(
            check_intent(&paid(), 2000, "usd", FORM),
            Err(PayCheck::AmountChanged)
        );
        assert_eq!(
            check_intent(&paid(), 25, "usd", FORM),
            Err(PayCheck::AmountChanged)
        );
    }

    #[test]
    fn a_different_currency_is_refused() {
        assert_eq!(
            check_intent(&paid(), 2500, "eur", FORM),
            Err(PayCheck::CurrencyChanged)
        );
    }

    #[test]
    fn the_amount_is_checked_before_the_currency() {
        assert_eq!(
            check_intent(&paid(), 1, "eur", FORM),
            Err(PayCheck::AmountChanged)
        );
    }

    #[test]
    fn a_payment_for_another_form_is_refused() {
        assert_eq!(
            check_intent(&paid(), 2500, "usd", "form-2"),
            Err(PayCheck::WrongForm)
        );
    }

    #[test]
    fn a_payment_with_no_form_metadata_is_refused() {
        let json = r#"{
            "id": "pi_3Example0123",
            "client_secret": "pi_3Example0123_secret_abcdef",
            "status": "succeeded",
            "amount": 2500,
            "currency": "usd",
            "metadata": {}
        }"#;
        let intent = parse_intent(json).expect("fixture parses");
        assert_eq!(intent.form, None);
        assert_eq!(
            check_intent(&intent, 2500, "usd", FORM),
            Err(PayCheck::WrongForm)
        );
    }

    #[test]
    fn a_missing_metadata_object_reads_as_no_form() {
        let json = r#"{
            "id": "pi_3Example0123",
            "client_secret": "pi_3Example0123_secret_abcdef",
            "status": "succeeded",
            "amount": 2500,
            "currency": "usd"
        }"#;
        let intent = parse_intent(json).expect("fixture parses");
        assert_eq!(intent.form, None);
    }

    #[test]
    fn a_body_missing_a_required_field_is_unexpected() {
        let no_secret = r#"{"id":"pi_1","status":"succeeded","amount":2500,"currency":"usd"}"#;
        let no_amount =
            r#"{"id":"pi_1","client_secret":"s","status":"succeeded","currency":"usd"}"#;
        let text_amount = r#"{"id":"pi_1","client_secret":"s","status":"succeeded","amount":"2500","currency":"usd"}"#;
        for body in [no_secret, no_amount, text_amount, "not json", ""] {
            assert_eq!(
                parse_intent(body).map(|_| ()),
                Err(StripeError::Unexpected),
                "body {body:?}"
            );
        }
    }

    #[test]
    fn the_intent_reads_its_fields_from_the_fixture() {
        let intent = paid();
        assert_eq!(intent.id, "pi_3Example0123");
        assert_eq!(intent.status, "succeeded");
        assert_eq!(intent.amount, 2500);
        assert_eq!(intent.currency, "usd");
        assert_eq!(intent.form.as_deref(), Some("form-1"));
    }

    #[test]
    fn intent_ids_must_be_pi_then_letters_digits_or_underscores() {
        for id in ["pi_3Abc", "pi_a_b_9", "pi_X"] {
            assert!(valid_intent_id(id), "{id}");
        }
        for id in [
            "", "pi_", "PI_3Abc", "ch_3Abc", "pi3Abc", "pi_a/b", "pi_../x", "pi_a b", "pi_a?x=1",
            "pi_a.b", "pi_a%2F", "pi_a\n",
        ] {
            assert!(!valid_intent_id(id), "{id:?}");
        }
    }

    #[test]
    fn fetch_refuses_a_bad_id_before_any_request() {
        for id in ["", "pi_", "ch_123", "pi_../../secret", "pi_a/b", "pi_a?x=1"] {
            assert_eq!(
                fetch_intent("rk_test_placeholder", id).map(|_| ()),
                Err(StripeError::BadPaymentId),
                "{id:?}"
            );
        }
    }

    #[test]
    fn amounts_are_bounded_at_fifty_and_99999999_minor_units() {
        assert_eq!(check_amount(49, "usd"), Err(StripeError::BadAmount));
        assert_eq!(check_amount(0, "usd"), Err(StripeError::BadAmount));
        assert_eq!(check_amount(-1, "usd"), Err(StripeError::BadAmount));
        assert_eq!(
            check_amount(100_000_000, "usd"),
            Err(StripeError::BadAmount)
        );
        assert_eq!(check_amount(50, "usd"), Ok(()));
        assert_eq!(check_amount(2500, "usd"), Ok(()));
        assert_eq!(check_amount(99_999_999, "usd"), Ok(()));
        assert_eq!(check_amount(29, "gbp"), Err(StripeError::BadAmount));
        assert_eq!(check_amount(30, "GBP"), Ok(()));
        assert_eq!(check_amount(100, "xyz"), Err(StripeError::BadAmount));
    }

    #[test]
    fn create_refuses_an_out_of_range_amount_before_any_request() {
        let low = create_intent("rk_test_placeholder", 49, "usd", FORM, "idem-1", None);
        assert_eq!(low.map(|_| ()), Err(StripeError::BadAmount));
        let high = create_intent(
            "rk_test_placeholder",
            100_000_000,
            "usd",
            FORM,
            "idem-1",
            None,
        );
        assert_eq!(high.map(|_| ()), Err(StripeError::BadAmount));
    }

    #[test]
    fn stripe_statuses_map_to_plain_errors() {
        assert_eq!(status_error(401), StripeError::Refused);
        assert_eq!(status_error(403), StripeError::Refused);
        assert_eq!(status_error(429), StripeError::Unreachable);
        assert_eq!(status_error(500), StripeError::Unreachable);
        assert_eq!(status_error(503), StripeError::Unreachable);
        assert_eq!(status_error(400), StripeError::Unexpected);
        assert_eq!(status_error(404), StripeError::Unexpected);
    }

    #[test]
    fn stripe_error_messages_are_the_plain_copy() {
        assert_eq!(
            StripeError::Unreachable.message(),
            "Luna could not reach Stripe. Try again."
        );
        assert_eq!(
            StripeError::Refused.message(),
            "Stripe refused the key saved for this form."
        );
    }

    #[test]
    fn no_error_message_or_debug_output_contains_a_key_or_secret() {
        let key = "rk_live_SECRETVALUE123";
        let errors = [
            StripeError::Unreachable,
            StripeError::Refused,
            StripeError::Unexpected,
            StripeError::BadAmount,
            StripeError::BadPaymentId,
        ];
        for err in errors {
            assert!(!err.to_string().contains("SECRETVALUE"));
            assert!(!err.to_string().contains(key));
        }
        let debug = format!("{:?}", paid());
        assert!(!debug.contains("pi_3Example0123_secret_abcdef"));
        assert!(debug.contains("<redacted>"));
    }

    #[test]
    fn every_pay_check_has_a_message() {
        for check in [
            PayCheck::NotPaid,
            PayCheck::AmountChanged,
            PayCheck::CurrencyChanged,
            PayCheck::WrongForm,
        ] {
            assert!(!check.message().is_empty());
        }
    }
}
