use super::*;

#[test]
fn form_path_match_is_case_insensitive() {
    assert!(is_form_path("forms/rsvp.lunaform"));
    assert!(is_form_path("RSVP.LUNAFORM"));
    assert!(!is_form_path("forms/rsvp.json"));
    assert!(!is_form_path("forms"));
}

#[test]
fn answers_db_swaps_the_extension() {
    let dir = tempfile::tempdir().unwrap();
    let form = dir.path().join("rsvp.lunaform");
    std::fs::write(&form, b"{}").unwrap();
    assert_eq!(
        store::db_path_for(&form).unwrap(),
        dir.path().join(".rsvp.lunaform.responses.sqlite")
    );
    // A private form keeps a Luna-owned sidecar name.
    let private = dir
        .path()
        .join(".luna-123e4567-e89b-12d3-a456-426614174000-rsvp");
    assert_eq!(
        store::db_path_for(&private).unwrap(),
        dir.path()
            .join(".luna-123e4567-e89b-12d3-a456-426614174000-rsvp.responses.sqlite")
    );
    assert!(store::db_path_for(&dir.path().join("rsvp.json")).is_none());
}

#[test]
fn allow_edits_defaults_to_allowed() {
    // Missing settings or flag -> allowed (old forms predate it).
    assert!(form_allows_edits(&Map::new()));
    let doc: Map<String, Value> =
        serde_json::from_value(json!({ "settings": { "collecting": true } })).unwrap();
    assert!(form_allows_edits(&doc));
    let doc: Map<String, Value> =
        serde_json::from_value(json!({ "settings": { "allowEdits": false } })).unwrap();
    assert!(!form_allows_edits(&doc));
}

#[test]
fn answers_accept_flat_values_only() {
    assert!(answer_value_ok(&json!("Yes")));
    assert!(answer_value_ok(&json!(3)));
    assert!(answer_value_ok(&json!(true)));
    assert!(answer_value_ok(&json!(null)));
    assert!(answer_value_ok(&json!(["a", "b"])));
    assert!(!answer_value_ok(&json!({"nested": 1})));
    assert!(!answer_value_ok(&json!([{"nested": 1}])));
}

fn doc() -> Map<String, Value> {
    serde_json::from_value(json!({
        "version": 1,
        "questions": [
            { "id": "q_1", "type": "choice", "label": "Coming?", "required": true,
              "config": { "options": ["Yes", "No"] } },
            { "id": "q_2", "type": "multi_choice", "label": "Sides",
              "config": { "options": ["Slaw", "Beans"] } },
            { "id": "q_3", "type": "short_text", "label": "Name" },
            { "id": "q_4", "type": "yes_no", "label": "Kids?" },
            { "id": "q_5", "type": "future_widget", "label": "Future" }
        ]
    }))
    .unwrap()
}

#[test]
fn validation_enforces_required_types_and_known_ids() {
    let doc = doc();
    // Required question missing -> refused.
    let answers = Map::new();
    assert!(validate_answers(&doc, &answers, None).is_err());
    // Required answered + optional empty -> fine.
    let answers: Map<String, Value> = serde_json::from_value(json!({ "q_1": "Yes" })).unwrap();
    assert!(validate_answers(&doc, &answers, None).is_ok());
    // Unknown question id (removed mid-answer) -> dropped, not refused.
    let mut answers: Map<String, Value> =
        serde_json::from_value(json!({ "q_1": "Yes", "q_99": "x" })).unwrap();
    keep_known_answers(&doc, &mut answers);
    assert!(!answers.contains_key("q_99"));
    assert!(validate_answers(&doc, &answers, None).is_ok());
    // An option nobody offered -> refused.
    let answers: Map<String, Value> = serde_json::from_value(json!({ "q_1": "Maybe" })).unwrap();
    assert!(validate_answers(&doc, &answers, None).is_err());
    // multi_choice needs an array of offered strings.
    let answers: Map<String, Value> =
        serde_json::from_value(json!({ "q_1": "Yes", "q_2": "Slaw" })).unwrap();
    assert!(validate_answers(&doc, &answers, None).is_err());
    let answers: Map<String, Value> =
        serde_json::from_value(json!({ "q_1": "Yes", "q_2": ["Slaw", "Beans"] })).unwrap();
    assert!(validate_answers(&doc, &answers, None).is_ok());
    let answers: Map<String, Value> =
        serde_json::from_value(json!({ "q_1": "Yes", "q_2": ["Slaw", "Pasta"] })).unwrap();
    assert!(validate_answers(&doc, &answers, None).is_err());
    // yes_no is the two strings only.
    let answers: Map<String, Value> =
        serde_json::from_value(json!({ "q_1": "Yes", "q_4": "yes" })).unwrap();
    assert!(validate_answers(&doc, &answers, None).is_ok());
    let answers: Map<String, Value> =
        serde_json::from_value(json!({ "q_1": "Yes", "q_4": "maybe" })).unwrap();
    assert!(validate_answers(&doc, &answers, None).is_err());
    // A type this build doesn't know accepts any flat value.
    let answers: Map<String, Value> =
        serde_json::from_value(json!({ "q_1": "Yes", "q_5": {"anything": "goes-ish"} })).unwrap();
    assert!(validate_answers(&doc, &answers, None).is_err()); // nested -> no
    let answers: Map<String, Value> =
        serde_json::from_value(json!({ "q_1": "Yes", "q_5": 42 })).unwrap();
    assert!(validate_answers(&doc, &answers, None).is_ok());
}

#[test]
fn email_number_other_and_skip_are_enforced() {
    let doc: Map<String, Value> = serde_json::from_value(json!({
        "questions": [
            { "id": "q_1", "type": "choice", "label": "Coming?", "required": true,
              "config": { "options": ["Yes", "No"] } },
            { "id": "q_2", "type": "email", "label": "Email", "required": true },
            { "id": "q_3", "type": "number", "label": "Guests",
              "config": { "min": 1, "max": 8 } },
            { "id": "q_4", "type": "short_text", "label": "Meal", "required": true,
              "logic": { "actions": ["hide"], "conditions": { "type": "group", "operator": "and",
                "items": [{ "type": "condition", "questionId": "q_1", "op": "equals", "value": "No" }] } } },
            { "id": "q_5", "type": "choice", "label": "Dish",
              "config": { "options": ["Salad"], "allowOther": true } }
        ]
    }))
    .unwrap();
    // A skipped required question doesn't block a "No".
    let answers: Map<String, Value> =
        serde_json::from_value(json!({ "q_1": "No", "q_2": "a@b.co" })).unwrap();
    assert!(validate_answers(&doc, &answers, None).is_ok());
    // A value sent for that hidden question is dropped, not stored or
    // type-checked.
    let answers: Map<String, Value> = serde_json::from_value(json!({
        "q_1": "No", "q_2": "a@b.co", "q_4": ["not text"]
    }))
    .unwrap();
    assert!(validate_answers(&doc, &answers, None).is_ok());
    let answers: Map<String, Value> = serde_json::from_value(json!({
        "q_1": "No", "q_2": "a@b.co", "q_4": "Fish"
    }))
    .unwrap();
    assert!(validate_answers(&doc, &answers, None).is_ok());
    // Coming Yes makes the meal required.
    let answers: Map<String, Value> =
        serde_json::from_value(json!({ "q_1": "Yes", "q_2": "a@b.co" })).unwrap();
    assert!(validate_answers(&doc, &answers, None).is_err());
    // Bad email, out-of-range number, and a free-text Other.
    let answers: Map<String, Value> =
        serde_json::from_value(json!({ "q_1": "No", "q_2": "not-an-email" })).unwrap();
    assert!(validate_answers(&doc, &answers, None).is_err());
    let answers: Map<String, Value> = serde_json::from_value(json!({
        "q_1": "Yes", "q_2": "a@b.co", "q_3": 9, "q_4": "Fish"
    }))
    .unwrap();
    assert!(validate_answers(&doc, &answers, None).is_err());
    let answers: Map<String, Value> = serde_json::from_value(json!({
        "q_1": "Yes", "q_2": "a@b.co", "q_3": 2, "q_4": "Fish", "q_5": "My stew"
    }))
    .unwrap();
    assert!(validate_answers(&doc, &answers, None).is_ok());
    assert!(upload_name_ok("0123456789abcdef.pdf"));
    assert!(!upload_name_ok("photo.pdf"));
    assert!(!upload_name_ok("0123456789abcdef.exe"));
}

#[test]
fn a_password_question_never_publishes_a_prefill() {
    let mut doc: Map<String, Value> = serde_json::from_value(json!({
        "questions": [
            { "id": "q_1", "type": "password", "label": "PIN", "prefill": "1234" },
            { "id": "q_2", "type": "short_text", "label": "Name", "prefill": "Ada" }
        ]
    }))
    .unwrap();
    strip_password_prefills(&mut doc);
    assert!(doc["questions"][0].get("prefill").is_none());
    assert_eq!(doc["questions"][1]["prefill"], "Ada");
}

#[test]
fn a_hidden_answer_cannot_hide_a_payment_from_a_variable() {
    let doc: Map<String, Value> = serde_json::from_value(json!({
        "questions": [
            { "id": "q_1", "type": "choice", "label": "Coupon?", "config": { "options": ["Yes", "No"] } },
            { "id": "q_2", "type": "number", "label": "Discount",
              "logic": { "actions": ["show"], "conditions": { "type": "group", "operator": "and",
                "items": [{ "type": "condition", "questionId": "q_1", "op": "equals", "value": "Yes" }] } } },
            { "id": "q_3", "type": "number", "label": "Price", "required": true },
            { "id": "q_4", "type": "payment", "label": "Pay",
              "config": { "amountMinor": 500, "currency": "usd" },
              "logic": { "actions": ["show"], "conditions": { "type": "group", "operator": "and",
                "items": [{ "type": "condition", "questionId": "v_total", "op": "greater_than", "value": 0 }] } } }
        ],
        "variables": [{ "id": "v_total", "expression": "{q_3} - {q_2}" }]
    }))
    .unwrap();
    // The discount is hidden because the coupon toggle is off. If it still
    // fed v_total, the payment would be hidden and the response would save
    // unpaid; dropping it makes the payment visible and required.
    let answers: Map<String, Value> = serde_json::from_value(json!({
        "q_1": "No", "q_2": 200, "q_3": 100
    }))
    .unwrap();
    let err = validate_answers(&doc, &answers, None).unwrap_err();
    assert!(
        err.1.0["error"]
            .as_str()
            .is_some_and(|message| message.contains("\"Pay\" still needs an answer.")),
        "{err:?}"
    );
}

#[test]
fn close_date_and_cap_are_separate_from_edits() {
    let open: Map<String, Value> =
        serde_json::from_value(json!({ "settings": { "closeOn": "1999-01-01" } })).unwrap();
    assert!(hard_closed_message(&open).is_some());
    let future: Map<String, Value> =
        serde_json::from_value(json!({ "settings": { "closeOn": "2999-01-01" } })).unwrap();
    assert!(hard_closed_message(&future).is_none());
    let capped: Map<String, Value> =
        serde_json::from_value(json!({ "settings": { "maxResponses": 2 } })).unwrap();
    assert_eq!(form_max_responses(&capped), Some(2));
}
#[test]
fn content_must_match_the_extension() {
    assert!(content_matches("pdf", b"%PDF-1.7 ..."));
    assert!(!content_matches("pdf", b"<html><script>"));
    assert!(content_matches(
        "png",
        &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0]
    ));
    assert!(content_matches("jpg", &[0xFF, 0xD8, 0xFF, 0xE0]));
    assert!(content_matches("webp", b"RIFF\0\0\0\0WEBPVP8 "));
    assert!(!content_matches("gif", b"GIF00"));
    assert_eq!(picture_ext("a.PDF"), None);
    assert_eq!(picture_ext("a.JPEG"), Some("jpg"));
}
#[test]
fn answer_text_limits_are_bytes_and_form_characters() {
    let plain: Value = json!({ "label": "Essay" });
    assert!(!answer_text_too_long(
        &plain,
        &"x".repeat(MAX_ANSWER_TEXT_BYTES)
    ));
    assert!(answer_text_too_long(
        &plain,
        &"x".repeat(MAX_ANSWER_TEXT_BYTES + 1)
    ));
    let short: Value = json!({ "label": "Nickname", "config": { "maxLength": 3 } });
    assert!(!answer_text_too_long(&short, "abc"));
    assert!(answer_text_too_long(&short, "abcd"));
    // A form's limit counts characters, not bytes.
    assert!(!answer_text_too_long(&short, "ééé"));
    // A larger form limit cannot lift the server cap.
    let loose: Value = json!({ "config": { "maxLength": 10_000_000 } });
    assert!(answer_text_too_long(
        &loose,
        &"x".repeat(MAX_ANSWER_TEXT_BYTES + 1)
    ));
}

#[test]
fn too_long_answers_name_the_question_or_say_it_generally() {
    let doc: Map<String, Value> = serde_json::from_value(json!({
        "questions": [
            { "id": "q_1", "type": "long_text", "label": "Your story" },
            { "id": "q_2", "type": "long_text" }
        ]
    }))
    .unwrap();
    let answers: Map<String, Value> = serde_json::from_value(json!({
        "q_1": "x".repeat(MAX_ANSWER_TEXT_BYTES + 1)
    }))
    .unwrap();
    let err = validate_answers(&doc, &answers, None).unwrap_err();
    assert_eq!(err.0, StatusCode::BAD_REQUEST);
    assert!(
        err.1.0["error"].as_str().unwrap().contains("Your story"),
        "{err:?}"
    );
    let answers: Map<String, Value> = serde_json::from_value(json!({
        "q_2": "x".repeat(MAX_ANSWER_TEXT_BYTES + 1)
    }))
    .unwrap();
    let err = validate_answers(&doc, &answers, None).unwrap_err();
    assert_eq!(err.0, StatusCode::BAD_REQUEST);
    assert_eq!(
        err.1.0["error"],
        "One answer is too long to save. Shorten it and try again."
    );
}

#[test]
fn every_answer_together_must_fit_the_payload_cap() {
    let mut answers = Map::new();
    for i in 0..5 {
        answers.insert(format!("q_{i}"), Value::String("y".repeat(30 * 1024)));
    }
    assert!(answers_payload_len(&answers) > MAX_ANSWER_PAYLOAD_BYTES);
    let small: Map<String, Value> = serde_json::from_value(json!({ "q_1": "hello" })).unwrap();
    assert!(answers_payload_len(&small) <= MAX_ANSWER_PAYLOAD_BYTES);
}

#[test]
fn a_form_bucket_bounds_submissions_from_every_address() {
    let dir = tempfile::tempdir().unwrap();
    let db = std::sync::Arc::new(crate::Db::new(
        crate::db::open(&dir.path().join("luna.db")).unwrap(),
    ));
    let max = crate::api::form_limits::submit_per_minute();
    let limiter = crate::rate_limit::RateLimiter::new(db, std::time::Duration::from_secs(60), max);
    let key = form_key("photos", "rsvp.lunaform");
    for _ in 0..max {
        assert!(limiter.allow(&key));
    }
    assert!(!limiter.allow(&key), "the form's budget is spent");
    // Another form is untouched, and the key never carries the path.
    assert!(limiter.allow(&form_key("photos", "potluck.lunaform")));
    assert!(!key.contains("rsvp"), "{key}");
    // The per-IP submit bucket is separate from the per-form one.
    assert!(limiter.allow(&respond_key("submit", "203.0.113.7")));
}

fn eq_group(question: &str, value: &str) -> Value {
    json!({ "type": "group", "operator": "and", "items": [
        { "type": "condition", "questionId": question, "op": "equals", "value": value }
    ] })
}

#[test]
fn require_and_hide_rules_decide_what_is_required() {
    let doc: Map<String, Value> = serde_json::from_value(json!({
        "version": 2,
        "questions": [
            { "id": "q_1", "type": "yes_no", "label": "Kids?" },
            { "id": "q_2", "type": "short_text", "label": "Ages",
              "logic": { "actions": ["require"], "conditions": eq_group("q_1", "yes") } },
            { "id": "q_3", "type": "short_text", "label": "Nickname", "required": true,
              "logic": { "actions": ["hide"], "conditions": eq_group("q_1", "yes") } }
        ]
    }))
    .unwrap();
    let no: Map<String, Value> =
        serde_json::from_value(json!({ "q_1": "no", "q_3": "Bo" })).unwrap();
    assert!(validate_answers(&doc, &no, None).is_ok());
    // Kids: ages become required, and the hidden nickname no longer is.
    let yes: Map<String, Value> = serde_json::from_value(json!({ "q_1": "yes" })).unwrap();
    let err = validate_answers(&doc, &yes, None).unwrap_err();
    assert!(
        err.1.0["error"].as_str().unwrap().contains("Ages"),
        "{err:?}"
    );
    let yes: Map<String, Value> =
        serde_json::from_value(json!({ "q_1": "yes", "q_2": "4 and 7" })).unwrap();
    assert!(validate_answers(&doc, &yes, None).is_ok());
}

#[test]
fn a_section_the_respondent_never_reaches_is_not_required() {
    let doc: Map<String, Value> = serde_json::from_value(json!({
        "version": 2,
        "questions": [
            { "id": "q_1", "type": "choice", "label": "Route", "config": { "options": ["A", "B"], "routes": { "B": "s_3" } } },
            { "id": "s_2", "type": "section", "label": "Only A" },
            { "id": "q_2", "type": "short_text", "label": "A details", "required": true },
            { "id": "s_3", "type": "section", "label": "Only B" },
            { "id": "q_3", "type": "short_text", "label": "B details", "required": true }
        ]
    }))
    .unwrap();
    let b: Map<String, Value> =
        serde_json::from_value(json!({ "q_1": "B", "q_3": "yes" })).unwrap();
    assert!(validate_answers(&doc, &b, None).is_ok());
    let a: Map<String, Value> =
        serde_json::from_value(json!({ "q_1": "A", "q_2": "x", "q_3": "y" })).unwrap();
    assert!(validate_answers(&doc, &a, None).is_ok());
    let a_missing: Map<String, Value> = serde_json::from_value(json!({ "q_1": "A" })).unwrap();
    assert!(validate_answers(&doc, &a_missing, None).is_err());
}

#[test]
fn matrix_and_phone_shapes_are_enforced_on_the_server() {
    let doc: Map<String, Value> = serde_json::from_value(json!({
        "version": 2,
        "questions": [
            { "id": "q_1", "type": "matrix", "label": "Grid",
              "config": { "rows": ["Food"], "columns": ["Good", "Bad"] } },
            { "id": "q_2", "type": "phone", "label": "Phone" }
        ]
    }))
    .unwrap();
    let ok: Map<String, Value> =
        serde_json::from_value(json!({ "q_1": { "Food": "Good" }, "q_2": "555 010 9999" }))
            .unwrap();
    assert!(answer_object_ok(&ok["q_1"]));
    assert!(validate_answers(&doc, &ok, None).is_ok());
    let wrong: Map<String, Value> =
        serde_json::from_value(json!({ "q_1": { "Food": "Meh" } })).unwrap();
    assert!(validate_answers(&doc, &wrong, None).is_err());
    let letters: Map<String, Value> =
        serde_json::from_value(json!({ "q_2": "call me maybe" })).unwrap();
    assert!(validate_answers(&doc, &letters, None).is_err());
}

#[test]
fn respondents_cannot_write_generated_or_layout_answers() {
    let doc: Map<String, Value> = serde_json::from_value(json!({
        "version": 2,
        "questions": [
            { "id": "q_1", "type": "short_text", "label": "Name" },
            { "id": "q_2", "type": "auto_id", "label": "Ticket" },
            { "id": "q_3", "type": "uuid", "label": "Code" },
            { "id": "q_4", "type": "heading", "label": "Hello" }
        ]
    }))
    .unwrap();
    let mut answers: Map<String, Value> = serde_json::from_value(json!({
        "q_1": "Ada", "q_2": 999, "q_3": "mine", "q_4": "x"
    }))
    .unwrap();
    keep_known_answers(&doc, &mut answers);
    // Generated and layout answers are dropped.
    assert!(!answers.contains_key("q_2"));
    assert!(!answers.contains_key("q_3"));
    assert!(!answers.contains_key("q_4"));
    assert_eq!(answers.len(), 1);
    assert_eq!(
        question_ids_of_type(&doc, "auto_id"),
        vec!["q_2".to_string()]
    );
    assert_eq!(question_ids_of_type(&doc, "uuid"), vec!["q_3".to_string()]);
}

#[test]
fn this_build_reads_the_envelope_version_the_browser_writes() {
    // `FORM_DOC_VERSION` in web/src/lib/formDocument.js is 4.
    assert_eq!(FORM_DOC_VERSION, 4);
}

#[test]
fn show_when_reveals_a_required_question_only_when_matched() {
    let doc: Map<String, Value> = serde_json::from_value(json!({
        "version": 4,
        "questions": [
            { "id": "q_1", "type": "yes_no", "label": "Kids?" },
            { "id": "q_2", "type": "short_text", "label": "Ages", "required": true,
              "logic": { "actions": ["show"], "conditions": eq_group("q_1", "yes") } }
        ]
    }))
    .unwrap();
    // Hidden by the show rule, so the required flag does not apply.
    let no: Map<String, Value> = serde_json::from_value(json!({ "q_1": "no" })).unwrap();
    assert!(validate_answers(&doc, &no, None).is_ok());
    // Shown, so the answer is required.
    let yes: Map<String, Value> = serde_json::from_value(json!({ "q_1": "yes" })).unwrap();
    let err = validate_answers(&doc, &yes, None).unwrap_err();
    assert!(
        err.1.0["error"].as_str().unwrap().contains("Ages"),
        "{err:?}"
    );
}

#[test]
fn hide_when_stops_a_required_question_from_being_enforced() {
    let doc: Map<String, Value> = serde_json::from_value(json!({
        "version": 4,
        "questions": [
            { "id": "q_1", "type": "yes_no", "label": "Kids?" },
            { "id": "q_2", "type": "short_text", "label": "Ages", "required": true,
              "logic": { "actions": ["hide"], "conditions": eq_group("q_1", "yes") } }
        ]
    }))
    .unwrap();
    let yes: Map<String, Value> = serde_json::from_value(json!({ "q_1": "yes" })).unwrap();
    assert!(validate_answers(&doc, &yes, None).is_ok());
    let no: Map<String, Value> = serde_json::from_value(json!({ "q_1": "no" })).unwrap();
    let err = validate_answers(&doc, &no, None).unwrap_err();
    assert!(
        err.1.0["error"].as_str().unwrap().contains("Ages"),
        "{err:?}"
    );
}

#[test]
fn require_when_makes_an_optional_question_required() {
    let doc: Map<String, Value> = serde_json::from_value(json!({
        "version": 4,
        "questions": [
            { "id": "q_1", "type": "yes_no", "label": "Kids?" },
            { "id": "q_2", "type": "short_text", "label": "Ages",
              "logic": { "actions": ["require"], "conditions": eq_group("q_1", "yes") } }
        ]
    }))
    .unwrap();
    let no: Map<String, Value> = serde_json::from_value(json!({ "q_1": "no" })).unwrap();
    assert!(validate_answers(&doc, &no, None).is_ok());
    let yes: Map<String, Value> = serde_json::from_value(json!({ "q_1": "yes" })).unwrap();
    let err = validate_answers(&doc, &yes, None).unwrap_err();
    assert!(
        err.1.0["error"].as_str().unwrap().contains("Ages"),
        "{err:?}"
    );
}

#[test]
fn optional_when_relaxes_a_required_question() {
    let doc: Map<String, Value> = serde_json::from_value(json!({
        "version": 4,
        "questions": [
            { "id": "q_1", "type": "yes_no", "label": "Kids?" },
            { "id": "q_2", "type": "short_text", "label": "Ages", "required": true,
              "logic": { "actions": ["optional"], "conditions": eq_group("q_1", "yes") } }
        ]
    }))
    .unwrap();
    let yes: Map<String, Value> = serde_json::from_value(json!({ "q_1": "yes" })).unwrap();
    assert!(validate_answers(&doc, &yes, None).is_ok());
    let no: Map<String, Value> = serde_json::from_value(json!({ "q_1": "no" })).unwrap();
    let err = validate_answers(&doc, &no, None).unwrap_err();
    assert!(
        err.1.0["error"].as_str().unwrap().contains("Ages"),
        "{err:?}"
    );
}

#[test]
fn a_disabled_question_is_never_required() {
    let doc: Map<String, Value> = serde_json::from_value(json!({
        "version": 4,
        "questions": [
            { "id": "q_1", "type": "yes_no", "label": "Kids?" },
            { "id": "q_2", "type": "short_text", "label": "Ages", "required": true,
              "logic": { "actions": ["disable"], "conditions": eq_group("q_1", "yes") } }
        ]
    }))
    .unwrap();
    // Disabled: left empty, it passes.
    let yes: Map<String, Value> = serde_json::from_value(json!({ "q_1": "yes" })).unwrap();
    assert!(validate_answers(&doc, &yes, None).is_ok());
    // A value sent for a disabled question still gets its shape checked, but
    // a short text is a valid shape, so it passes too.
    let yes_with_value: Map<String, Value> =
        serde_json::from_value(json!({ "q_1": "yes", "q_2": "4" })).unwrap();
    assert!(validate_answers(&doc, &yes_with_value, None).is_ok());
    // Enabled again: the required flag applies.
    let no: Map<String, Value> = serde_json::from_value(json!({ "q_1": "no" })).unwrap();
    assert!(validate_answers(&doc, &no, None).is_err());
}

#[test]
fn a_stale_answer_for_a_layout_block_is_dropped_not_refused() {
    let doc: Map<String, Value> = serde_json::from_value(json!({
        "version": 4,
        "questions": [
            { "id": "q_1", "type": "heading", "label": "Hello" },
            { "id": "s_1", "type": "section", "label": "Next" },
            { "id": "q_2", "type": "short_text", "label": "Name" }
        ]
    }))
    .unwrap();
    // The owner turned q_1 and s_1 into layout blocks after the respondent
    // loaded the form: their old values are dropped and the rest still saves.
    let mut sent: Map<String, Value> =
        serde_json::from_value(json!({ "q_1": "x", "s_1": "y", "q_2": "Ada" })).unwrap();
    keep_known_answers(&doc, &mut sent);
    assert!(!sent.contains_key("q_1"));
    assert!(!sent.contains_key("s_1"));
    assert_eq!(sent.get("q_2").and_then(|v| v.as_str()), Some("Ada"));
    assert!(validate_answers(&doc, &sent, None).is_ok());
}

#[test]
fn required_item_inside_a_hidden_section_is_not_enforced() {
    let doc: Map<String, Value> = serde_json::from_value(json!({
        "version": 4,
        "questions": [
            { "id": "q_1", "type": "yes_no", "label": "Kids?" },
            { "id": "s_1", "type": "section", "label": "Family",
              "logic": { "actions": ["show"], "conditions": eq_group("q_1", "yes") } },
            { "id": "q_2", "type": "short_text", "label": "Ages", "required": true }
        ]
    }))
    .unwrap();
    // The section is hidden, so the item after it is hidden too.
    let no: Map<String, Value> = serde_json::from_value(json!({ "q_1": "no" })).unwrap();
    assert!(validate_answers(&doc, &no, None).is_ok());
    // The section shows, so the item after it is required.
    let yes: Map<String, Value> = serde_json::from_value(json!({ "q_1": "yes" })).unwrap();
    let err = validate_answers(&doc, &yes, None).unwrap_err();
    assert!(
        err.1.0["error"].as_str().unwrap().contains("Ages"),
        "{err:?}"
    );
}

#[test]
fn required_item_on_a_reachable_page_is_enforced() {
    let doc: Map<String, Value> = serde_json::from_value(json!({
        "version": 4,
        "questions": [
            { "id": "q_1", "type": "short_text", "label": "Name", "required": true },
            { "id": "s_1", "type": "section", "label": "Second page" },
            { "id": "q_2", "type": "short_text", "label": "Email", "required": true }
        ]
    }))
    .unwrap();
    // The second page is always reached here, so its required item counts.
    let first_only: Map<String, Value> = serde_json::from_value(json!({ "q_1": "Ada" })).unwrap();
    let err = validate_answers(&doc, &first_only, None).unwrap_err();
    assert!(
        err.1.0["error"].as_str().unwrap().contains("Email"),
        "{err:?}"
    );
    let both: Map<String, Value> =
        serde_json::from_value(json!({ "q_1": "Ada", "q_2": "ada@example.com" })).unwrap();
    assert!(validate_answers(&doc, &both, None).is_ok());
}

fn doc_with(settings: Value) -> Map<String, Value> {
    let mut doc = Map::new();
    doc.insert("settings".into(), settings);
    doc
}

#[test]
fn closed_message_uses_the_owner_text_when_set() {
    let doc = doc_with(json!({ "collecting": false, "closedMessage": "  Back in March.  " }));
    assert_eq!(hard_closed_message(&doc).as_deref(), Some("Back in March."));

    let doc = doc_with(json!({ "collecting": false, "closedMessage": "   " }));
    assert_eq!(
        hard_closed_message(&doc).as_deref(),
        Some("This form isn't collecting answers anymore.")
    );

    let doc = doc_with(json!({ "closeOn": "2000-01-01", "closedMessage": "Too late." }));
    assert_eq!(hard_closed_message(&doc).as_deref(), Some("Too late."));
    let doc = doc_with(json!({ "closeOn": "2000-01-01" }));
    assert!(hard_closed_message(&doc).unwrap().contains("2000-01-01"));

    assert!(hard_closed_message(&doc_with(json!({ "closedMessage": "x" }))).is_none());
}

#[test]
fn custom_messages_are_capped_at_500_characters() {
    // Multi-byte text: the cap counts characters, not bytes.
    let long = "é".repeat(600);
    let doc = doc_with(json!({ "collecting": false, "closedMessage": long.clone() }));
    let closed = hard_closed_message(&doc).expect("closed");
    assert_eq!(closed.chars().count(), MAX_SETTING_TEXT_CHARS);
    assert!(closed.chars().all(|c| c == 'é'));

    let doc = doc_with(json!({ "fullMessage": long }));
    assert_eq!(full_text(&doc).chars().count(), MAX_SETTING_TEXT_CHARS);

    // Trimming happens before the cap, so padding does not eat the allowance.
    let padded = format!("   {}   ", "a".repeat(10));
    let doc = doc_with(json!({ "fullMessage": padded }));
    assert_eq!(full_text(&doc), "a".repeat(10));
}

#[test]
fn form_str_setting_trims_and_rejects_blank_or_non_text() {
    let doc = doc_with(json!({
        "padded": "  Hello  ",
        "blank": "   ",
        "number": 5,
        "nothing": null,
    }));
    assert_eq!(form_str_setting(&doc, "padded"), Some("Hello"));
    assert_eq!(form_str_setting(&doc, "blank"), None);
    assert_eq!(form_str_setting(&doc, "number"), None);
    assert_eq!(form_str_setting(&doc, "nothing"), None);
    assert_eq!(form_str_setting(&doc, "missing"), None);
}

#[test]
fn full_message_uses_the_owner_text_when_set() {
    assert_eq!(
        full_text(&doc_with(json!({ "fullMessage": "Sold out." }))),
        "Sold out."
    );
    assert_eq!(
        full_text(&doc_with(json!({ "fullMessage": "" }))),
        "This form has all the answers it can take."
    );
    assert_eq!(
        full_text(&doc_with(json!({}))),
        "This form has all the answers it can take."
    );
}

#[test]
fn auto_delete_days_reads_like_the_browser() {
    let days = |v: Value| form_auto_delete_days(&doc_with(json!({ "autoDeleteDays": v })));
    assert_eq!(days(json!(30)), Some(30));
    assert_eq!(days(json!(30.9)), Some(30));
    assert_eq!(days(json!("45")), Some(45));
    assert_eq!(days(json!(0)), None);
    assert_eq!(days(json!(-5)), None);
    assert_eq!(days(json!(0.5)), None);
    assert_eq!(days(json!("soon")), None);
    assert_eq!(days(json!(null)), None);
    assert_eq!(days(json!(99999)), Some(AUTO_DELETE_MAX_DAYS));
    assert_eq!(days(json!(1e300)), Some(AUTO_DELETE_MAX_DAYS));
    assert_eq!(form_auto_delete_days(&doc_with(json!({}))), None);
    assert_eq!(auto_delete_cutoff(1_000_000, 2), 1_000_000 - 172_800);
}

/// One question with id `q` and label `Answer`. `extra` adds `config`,
/// `required` and the like.
fn one(kind: &str, extra: Value) -> Value {
    let mut question = json!({ "id": "q", "type": kind, "label": "Answer" });
    question
        .as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    question
}

fn form_with(question: Value) -> Map<String, Value> {
    serde_json::from_value(json!({ "version": 1, "questions": [question] })).unwrap()
}

/// Submits `value` as the answer to `question` and says whether it is stored.
fn accepted_with(question: Value, value: Value, can_attach: Option<&dyn Fn(&str) -> bool>) -> bool {
    let answers: Map<String, Value> = serde_json::from_value(json!({ "q": value })).unwrap();
    validate_answers(&form_with(question), &answers, can_attach).is_ok()
}

fn accepted(question: Value, value: Value) -> bool {
    accepted_with(question, value, None)
}

/// The sentence the respondent sees when `value` is refused.
fn refusal(question: Value, value: Value) -> String {
    let answers: Map<String, Value> = serde_json::from_value(json!({ "q": value })).unwrap();
    let (_, body) = validate_answers(&form_with(question), &answers, None).unwrap_err();
    body.0["error"].as_str().unwrap().to_string()
}

#[test]
fn long_text_and_password_submit_checks() {
    let long = one("long_text", json!({ "config": { "maxLength": 10 } }));
    assert!(accepted(long.clone(), json!("short one")));
    assert!(!accepted(long.clone(), json!("this is far too long")));
    assert!(!accepted(long, json!(5)));
    let pass = one("password", json!({ "required": true }));
    assert!(accepted(pass.clone(), json!("hunter22")));
    assert!(!accepted(pass.clone(), json!(["not", "text"])));
    assert!(!accepted(pass, json!(false)));
}

#[test]
fn phone_url_and_barcode_submit_checks() {
    let phone = one("phone", json!({}));
    assert!(accepted(phone.clone(), json!("+1 (555) 010-9999")));
    assert!(!accepted(phone.clone(), json!("call me")));
    assert!(!accepted(phone, json!("12")));
    let url = one("url", json!({}));
    assert!(accepted(url.clone(), json!("https://example.com/a?b=1")));
    assert!(!accepted(url.clone(), json!("example.com")));
    assert!(!accepted(url, json!("https://")));
    let barcode = one("barcode", json!({}));
    assert!(accepted(barcode.clone(), json!("123456")));
    assert!(!accepted(barcode, json!("x".repeat(513))));
}

#[test]
fn masked_text_submits_its_mask() {
    let masked = one("short_text", json!({ "config": { "mask": "99-9" } }));
    assert!(accepted(masked.clone(), json!("12-3")));
    assert!(!accepted(masked, json!("1a-3")));
}

#[test]
fn checkboxes_submit_only_booleans() {
    let agree = one("agree", json!({}));
    assert!(accepted(agree.clone(), json!(true)));
    // An optional box holding a non-boolean is refused, not skipped.
    assert!(!accepted(agree, json!("yes")));
    // A required box must be ticked.
    let required = one("agree", json!({ "required": true }));
    assert!(accepted(required.clone(), json!(true)));
    assert!(!accepted(required, json!(false)));
    let toggle = one("toggle", json!({}));
    assert!(accepted(toggle.clone(), json!(true)));
    assert!(accepted(toggle.clone(), json!(false)));
    assert!(!accepted(toggle, json!("on")));
    // A required switch, like a required checkbox, must be on.
    let required_toggle = one("toggle", json!({ "required": true }));
    assert!(accepted(required_toggle.clone(), json!(true)));
    assert!(!accepted(required_toggle.clone(), json!(false)));
    assert!(refusal(required_toggle, json!(false)).contains("still needs an answer"));
}

#[test]
fn is_answered_mirrors_the_browser_rules() {
    let q = |kind: &str, config: Value| json!({ "type": kind, "config": config });
    // Same cases as `isAnswered` in questionTypes.test.js.
    assert!(!is_answered(&q("agree", json!({})), Some(&json!(false))));
    assert!(is_answered(&q("agree", json!({})), Some(&json!(true))));
    assert!(!is_answered(&q("toggle", json!({})), Some(&json!(false))));
    assert!(is_answered(&q("toggle", json!({})), Some(&json!(true))));
    assert!(!is_answered(&q("short_text", json!({})), Some(&json!({}))));
    let range = q("date_range", json!({}));
    assert!(!is_answered(&range, Some(&json!({}))));
    assert!(!is_answered(
        &range,
        Some(&json!({ "start": "2026-01-01" }))
    ));
    assert!(!is_answered(
        &range,
        Some(&json!({ "start": "2026-01-01", "end": " " }))
    ));
    assert!(is_answered(
        &range,
        Some(&json!({ "start": "2026-01-01", "end": "2026-01-02" }))
    ));
    let grid = q(
        "matrix",
        json!({ "rows": ["A", " ", "B", "A"], "columns": ["x"] }),
    );
    assert!(!is_answered(&grid, Some(&json!({}))));
    assert!(!is_answered(&grid, Some(&json!({ "A": "x" }))));
    assert!(is_answered(&grid, Some(&json!({ "A": "x", "B": "x" }))));
    let ranking = q("ranking", json!({ "options": ["a", "b", "b", ""] }));
    assert!(!is_answered(&ranking, Some(&json!(["a"]))));
    assert!(is_answered(&ranking, Some(&json!(["b", "a"]))));
}

#[test]
fn a_half_filled_range_or_empty_grid_is_not_an_answer() {
    let range = one("date_range", json!({ "required": true }));
    let message = refusal(range.clone(), json!({ "start": "2026-01-01" }));
    assert!(message.contains("still needs an answer"), "{message}");
    let grid = one(
        "matrix",
        json!({ "required": true, "config": { "rows": ["A"], "columns": ["x"] } }),
    );
    assert!(refusal(grid, json!({})).contains("still needs an answer"));
}

#[test]
fn blank_and_repeated_labels_are_ignored_like_the_browser() {
    let grid = one(
        "matrix",
        json!({ "config": { "rows": ["A", "", "  ", "A", "B"], "columns": ["x", " ", "y"] } }),
    );
    assert!(accepted(grid.clone(), json!({ "A": "x", "B": "y" })));
    assert!(!accepted(grid, json!({ "A": "x", "B": " " })));
    let ranking = one(
        "ranking",
        json!({ "config": { "options": ["a", "a", " ", "b"] } }),
    );
    assert!(accepted(ranking.clone(), json!(["b", "a"])));
    assert!(!accepted(ranking.clone(), json!(["a", "a"])));
    assert!(!accepted(ranking, json!(["a", "a", "b"])));
}

#[test]
fn urls_ignore_case_and_surrounding_spaces() {
    let url = one("url", json!({}));
    for good in ["HTTP://Example.com", " https://x.com ", "Https://x.com/a"] {
        assert!(accepted(url.clone(), json!(good)), "{good}");
    }
    for bad in [
        "http:example.com",
        "https://",
        "ftp://x.com",
        "https://a b.com",
        "x.com",
    ] {
        assert!(!accepted(url.clone(), json!(bad)), "{bad}");
    }
}

#[test]
fn rating_scale_and_slider_submit_numbers_in_range() {
    let rating = one("rating", json!({}));
    assert!(accepted(rating.clone(), json!(3)));
    assert!(!accepted(rating.clone(), json!(6)));
    assert!(!accepted(rating, json!(2.5)));
    let scale = one("scale", json!({ "config": { "min": 0, "max": 10 } }));
    assert!(accepted(scale.clone(), json!(0)));
    assert!(!accepted(scale, json!(11)));
    let slider = one(
        "slider",
        json!({ "config": { "min": 0, "max": 100, "step": 5 } }),
    );
    assert!(accepted(slider.clone(), json!(15)));
    assert!(!accepted(slider, json!(16)));
}

#[test]
fn time_submits_a_24_hour_clock_time() {
    let time = one("time", json!({}));
    assert!(accepted(time.clone(), json!("09:30")));
    assert!(!accepted(time.clone(), json!("24:00")));
    assert!(!accepted(time, json!(930)));
}

#[test]
fn date_submits_a_real_day_inside_its_window() {
    let date = one("date", json!({}));
    assert!(accepted(date.clone(), json!("2026-03-14")));
    assert!(!accepted(date.clone(), json!("2026-02-30")));
    assert!(!accepted(date, json!(20260314)));
    // The window is checked against the server's clock, so these dates sit
    // far enough from today to hold whatever day the test runs.
    let no_past = one("date", json!({ "config": { "noPast": true } }));
    assert!(accepted(no_past.clone(), json!("2999-01-01")));
    assert!(!accepted(no_past, json!("1999-01-01")));
    let no_future = one("date", json!({ "config": { "noFuture": true } }));
    assert!(accepted(no_future.clone(), json!("1999-01-01")));
    assert!(!accepted(no_future, json!("2999-01-01")));
}

#[test]
fn date_range_submits_both_ends_in_order_and_inside_its_window() {
    let range = one("date_range", json!({}));
    assert!(accepted(
        range.clone(),
        json!({ "start": "2026-01-01", "end": "2026-01-02" })
    ));
    assert!(!accepted(
        range.clone(),
        json!({ "start": "2026-01-03", "end": "2026-01-02" })
    ));
    assert!(!accepted(range, json!({ "start": "2026-01-03" })));
    let no_future = one("date_range", json!({ "config": { "noFuture": true } }));
    assert!(accepted(
        no_future.clone(),
        json!({ "start": "1999-01-01", "end": "1999-01-02" })
    ));
    assert!(!accepted(
        no_future,
        json!({ "start": "1999-01-01", "end": "2999-01-02" })
    ));
}

#[test]
fn date_with_time_takes_a_day_and_a_clock_time() {
    let stamped = one("date", json!({ "config": { "includeTime": true } }));
    assert!(accepted(stamped.clone(), json!("2026-03-14T09:30")));
    assert!(!accepted(stamped.clone(), json!("2026-03-14T24:00")));
    assert!(!accepted(stamped.clone(), json!("2026-03-14T")));
    assert!(!accepted(stamped.clone(), json!("2026-02-30T09:30")));
    // Without includeTime a stamp is not a date.
    assert!(!accepted(one("date", json!({})), json!("2026-03-14T09:30")));
    // The window looks at the day only.
    let no_past = one(
        "date",
        json!({ "config": { "includeTime": true, "noPast": true } }),
    );
    assert!(accepted(no_past.clone(), json!("2999-01-01T08:00")));
    assert!(!accepted(no_past, json!("1999-01-01T08:00")));
}

#[test]
fn a_cleared_date_range_is_no_answer() {
    let cleared = json!({ "start": "", "end": "" });
    assert!(accepted(one("date_range", json!({})), cleared.clone()));
    let required = one("date_range", json!({ "required": true }));
    let message = refusal(required, cleared);
    assert!(message.contains("still needs an answer"), "{message}");
}

#[test]
fn a_refusal_says_what_to_change() {
    let phone = refusal(one("phone", json!({})), json!("abc"));
    assert!(phone.contains("phone number"), "{phone}");
    let range = refusal(
        one("date_range", json!({})),
        json!({ "start": "2026-01-01", "end": "" }),
    );
    assert!(range.contains("start date and an end date"), "{range}");
    let payment = refusal(one("payment", json!({})), json!("not a payment"));
    assert!(payment.contains("Pay again"), "{payment}");
    let window = refusal(
        one("date", json!({ "config": { "noPast": true } })),
        json!("1999-01-01"),
    );
    assert!(window.contains("Pick today or a later date"), "{window}");
}

#[test]
fn matrix_submits_one_listed_column_per_row() {
    let matrix = one(
        "matrix",
        json!({ "config": { "rows": ["A", "B"], "columns": ["x", "y"] } }),
    );
    assert!(accepted(matrix.clone(), json!({ "A": "x", "B": "y" })));
    assert!(!accepted(matrix.clone(), json!({ "A": "x" })));
    assert!(!accepted(matrix.clone(), json!({ "A": "x", "B": "z" })));
    assert!(!accepted(matrix, json!("x")));
    // An empty grid is no answer: an optional one is skipped, a required one is refused.
    let optional = one(
        "matrix",
        json!({ "config": { "rows": ["A"], "columns": ["x"] } }),
    );
    assert!(accepted(optional, json!({})));
    let required = one(
        "matrix",
        json!({ "required": true, "config": { "rows": ["A"], "columns": ["x"] } }),
    );
    assert!(!accepted(required.clone(), json!({})));
    assert!(accepted(required, json!({ "A": "x" })));
}

#[test]
fn ranking_submits_every_option_once() {
    let ranking = one("ranking", json!({ "config": { "options": ["a", "b"] } }));
    assert!(accepted(ranking.clone(), json!(["b", "a"])));
    assert!(!accepted(ranking.clone(), json!(["a", "a"])));
    assert!(!accepted(ranking.clone(), json!(["a"])));
    assert!(!accepted(ranking, json!("a")));
}

#[test]
fn multi_file_submits_named_uploads_within_its_limit() {
    let files = one("multi_file", json!({ "config": { "maxFiles": 2 } }));
    let two_names = json!(["0123456789abcdef.png", "fedcba9876543210.pdf"]);
    assert!(accepted_with(
        files.clone(),
        two_names.clone(),
        Some(&|_: &str| true)
    ));
    assert!(!accepted_with(
        files.clone(),
        json!([
            "0123456789abcdef.png",
            "fedcba9876543210.pdf",
            "aaaaaaaaaaaaaaaa.png"
        ]),
        Some(&|_: &str| true)
    ));
    assert!(!accepted_with(
        files.clone(),
        json!(["0123456789abcdef.png", "0123456789abcdef.png"]),
        Some(&|_: &str| true)
    ));
    assert!(!accepted(files.clone(), json!(["photo.png"])));
    // A name this respondent did not upload is refused.
    assert!(!accepted_with(files, two_names, Some(&|_: &str| false)));
}

#[test]
fn signature_submits_a_png_this_respondent_drew() {
    let signature = one("signature", json!({}));
    let drawn = json!("0123456789abcdef.png");
    assert!(accepted_with(
        signature.clone(),
        drawn.clone(),
        Some(&|_: &str| true)
    ));
    assert!(!accepted_with(
        signature.clone(),
        drawn,
        Some(&|_: &str| false)
    ));
    assert!(!accepted(signature.clone(), json!("0123456789abcdef.jpg")));
    assert!(!accepted(signature, json!("../etc/passwd.png")));
}

#[test]
fn payment_answers_are_only_checked_for_shape_here() {
    // Whether a payment id was really paid is Stripe's answer, fetched by the
    // submit; this layer only refuses what could not be a payment id.
    let payment = one(
        "payment",
        json!({ "config": { "amountMinor": 500, "currency": "usd" } }),
    );
    assert!(accepted(payment.clone(), json!("pi_3Example")));
    assert!(!accepted(payment.clone(), json!("cs_3Example")));
    assert!(!accepted(payment, json!("pi_")));
}

#[test]
fn refusals_name_the_answer_and_files_ask_for_the_file_again() {
    let masked = one(
        "short_text",
        json!({ "label": "Name", "config": { "mask": "99-9" } }),
    );
    assert_eq!(
        refusal(masked, json!("1a-3")),
        "Check \"Name\". Enter it in this format: 00-0."
    );
    let signature = one("signature", json!({ "label": "Sign here" }));
    assert_eq!(
        refusal(signature, json!("0123456789abcdef.jpg")),
        "Attach the file for \"Sign here\" again."
    );
    let photos = one(
        "multi_file",
        json!({ "label": "Photos", "config": { "maxFiles": 1 } }),
    );
    assert_eq!(
        refusal(
            photos,
            json!(["0123456789abcdef.png", "fedcba9876543210.png"])
        ),
        "Attach the file for \"Photos\" again."
    );
}
