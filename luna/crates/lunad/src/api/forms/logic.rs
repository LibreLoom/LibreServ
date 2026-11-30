//! Form logic on the server: condition groups, the actions a rule can take,
//! and section routing. This is a line-for-line mirror of
//! `luna/web/src/lib/formConditions.js` and `formFlow.js`; change one and
//! change the other. The respondent's browser hides questions for comfort,
//! and this module is what actually decides, so a hand-made request cannot
//! skip a required question or fill a hidden one.

use std::collections::{HashMap, HashSet};

use serde_json::{Map, Value};

/// Deepest nesting of condition groups that is evaluated; deeper is false.
const MAX_GROUP_DEPTH: usize = 8;

/// Blocks that show something but never take an answer.
const LAYOUT_TYPES: [&str; 7] = [
    "section", "text", "heading", "divider", "image", "video", "rich_text",
];

/// Whether a question type is display-only (never answered, never required).
pub fn is_layout_type(qtype: &str) -> bool {
    LAYOUT_TYPES.contains(&qtype)
}

/// What a question's logic says for a set of answers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct QuestionState {
    pub visible: bool,
    pub required: bool,
    pub enabled: bool,
}

const UNREACHED: QuestionState = QuestionState {
    visible: false,
    required: false,
    enabled: false,
};

fn is_empty_answer(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => true,
        Some(Value::Array(items)) => items.is_empty(),
        Some(Value::String(s)) => s.trim().is_empty(),
        Some(_) => false,
    }
}

/// JS `String(number)`: whole numbers print without a decimal point.
fn number_text(n: &serde_json::Number) -> String {
    if let Some(i) = n.as_i64() {
        return i.to_string();
    }
    if let Some(u) = n.as_u64() {
        return u.to_string();
    }
    match n.as_f64() {
        Some(f) if f.fract() == 0.0 && f.abs() < 1e15 => format!("{}", f as i64),
        Some(f) => format!("{f}"),
        None => String::new(),
    }
}

/// Lowercased, trimmed text of a value. Text compares ignore case.
fn text_of(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.trim().to_lowercase(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => number_text(n).to_lowercase(),
        Some(other) => other.to_string().trim().to_lowercase(),
    }
}

/// Text of a single answer, or `None` when it is empty or a list.
fn single_text(answer: Option<&Value>) -> Option<String> {
    if is_empty_answer(answer) || matches!(answer, Some(Value::Array(_))) {
        return None;
    }
    Some(text_of(answer))
}

/// A number from an answer or a condition value. Blank text, booleans and
/// lists give `None`, so every numeric comparison is false.
fn to_number(value: Option<&Value>) -> Option<f64> {
    match value {
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) if !s.trim().is_empty() => {
            s.trim().parse::<f64>().ok().filter(|f| f.is_finite())
        }
        _ => None,
    }
}

fn answer_length(answer: Option<&Value>) -> usize {
    if is_empty_answer(answer) {
        return 0;
    }
    match answer {
        Some(Value::Array(items)) => items.len(),
        Some(Value::String(s)) => s.trim().chars().count(),
        Some(Value::Number(n)) => number_text(n).chars().count(),
        Some(Value::Bool(b)) => b.to_string().chars().count(),
        _ => 0,
    }
}

fn is_checked(answer: Option<&Value>) -> bool {
    if matches!(answer, Some(Value::Array(_))) {
        return false;
    }
    matches!(answer, Some(Value::Bool(true))) || matches!(text_of(answer).as_str(), "yes" | "true")
}

fn answer_equals(answer: Option<&Value>, expected: Option<&Value>) -> bool {
    single_text(answer).is_some_and(|text| text == text_of(expected))
}

fn answer_contains(answer: Option<&Value>, expected: Option<&Value>) -> bool {
    let needle = text_of(expected);
    if let Some(Value::Array(items)) = answer {
        return items.iter().any(|item| text_of(Some(item)) == needle);
    }
    single_text(answer).is_some_and(|text| text.contains(&needle))
}

/// Whole days since 1970-01-01 for a `YYYY-MM-DD` string that names a real
/// calendar day.
pub fn day_number(value: &str) -> Option<i64> {
    let bytes = value.as_bytes();
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    let digits_ok = bytes
        .iter()
        .enumerate()
        .all(|(i, b)| i == 4 || i == 7 || b.is_ascii_digit());
    if !digits_ok {
        return None;
    }
    let year: i64 = value[0..4].parse().ok()?;
    let month: i64 = value[5..7].parse().ok()?;
    let day: i64 = value[8..10].parse().ok()?;
    if !(1..=12).contains(&month) || day < 1 {
        return None;
    }
    let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    let days_in_month = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        _ if leap => 29,
        _ => 28,
    };
    if day > days_in_month {
        return None;
    }
    // Days from civil (Howard Hinnant).
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some(era * 146097 + doe - 719468)
}

fn compare_dates(
    answer: Option<&Value>,
    expected: Option<&Value>,
    test: impl Fn(&str, &str) -> bool,
) -> bool {
    let a = answer.and_then(|v| v.as_str()).unwrap_or("").trim();
    let b = expected.and_then(|v| v.as_str()).unwrap_or("").trim();
    !a.is_empty() && !b.is_empty() && test(a, b)
}

/// Is one condition true? `today` is `YYYY-MM-DD` on the server's clock.
/// An unknown operator or a malformed condition is false, never an error.
pub fn evaluate_condition(
    condition: &Value,
    answer: Option<&Value>,
    other_answer: Option<&Value>,
    today: &str,
) -> bool {
    let Some(cond) = condition.as_object() else {
        return false;
    };
    let uses_other = cond
        .get("valueQuestionId")
        .and_then(|v| v.as_str())
        .is_some_and(|id| !id.is_empty());
    let expected = if uses_other {
        other_answer
    } else {
        cond.get("value")
    };
    let size = to_number(expected);
    let number = to_number(answer);
    let both = || number.zip(size);
    let length = answer_length(answer) as f64;
    match cond.get("op").and_then(|v| v.as_str()).unwrap_or("") {
        "equals" => answer_equals(answer, expected),
        "not_equals" => !answer_equals(answer, expected),
        "contains" => answer_contains(answer, expected),
        "not_contains" => !answer_contains(answer, expected),
        "starts_with" => {
            single_text(answer).is_some_and(|text| text.starts_with(&text_of(expected)))
        }
        "ends_with" => single_text(answer).is_some_and(|text| text.ends_with(&text_of(expected))),
        "is_empty" => is_empty_answer(answer),
        "is_not_empty" => !is_empty_answer(answer),
        "length_equals" => size.is_some_and(|s| length == s),
        "length_greater" => size.is_some_and(|s| length > s),
        "length_less" => size.is_some_and(|s| length < s),
        "greater_than" => both().is_some_and(|(n, s)| n > s),
        "less_than" => both().is_some_and(|(n, s)| n < s),
        "greater_equal" => both().is_some_and(|(n, s)| n >= s),
        "less_equal" => both().is_some_and(|(n, s)| n <= s),
        "is_checked" => is_checked(answer),
        "is_not_checked" => !is_checked(answer),
        "before" => compare_dates(answer, expected, |a, b| a < b),
        "after" => compare_dates(answer, expected, |a, b| a > b),
        "on_or_before" => compare_dates(answer, expected, |a, b| a <= b),
        "on_or_after" => compare_dates(answer, expected, |a, b| a >= b),
        "within_days" => {
            let day = answer.and_then(|v| v.as_str()).and_then(day_number);
            match (day, day_number(today), size) {
                (Some(day), Some(now), Some(size)) => ((day - now).abs() as f64) <= size,
                _ => false,
            }
        }
        _ => false,
    }
}

/// Is a condition or a group of them true for these answers? An empty group
/// is true; a node nested deeper than eight levels is false.
pub fn evaluate_group(node: &Value, answers: &Map<String, Value>, today: &str) -> bool {
    evaluate_node(node, answers, today, 0)
}

fn evaluate_node(node: &Value, answers: &Map<String, Value>, today: &str, depth: usize) -> bool {
    let Some(obj) = node.as_object() else {
        return false;
    };
    if depth > MAX_GROUP_DEPTH {
        return false;
    }
    match obj.get("type").and_then(|v| v.as_str()) {
        Some("group") => {
            let children: &[Value] = obj
                .get("children")
                .and_then(|v| v.as_array())
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            if children.is_empty() {
                return true;
            }
            let test = |child: &Value| evaluate_node(child, answers, today, depth + 1);
            if obj.get("operator").and_then(|v| v.as_str()) == Some("or") {
                children.iter().any(test)
            } else {
                children.iter().all(test)
            }
        }
        Some("condition") => {
            let question = obj.get("questionId").and_then(|v| v.as_str()).unwrap_or("");
            let other = obj
                .get("valueQuestionId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.is_empty())
                .and_then(|id| answers.get(id));
            evaluate_condition(node, answers.get(question), other, today)
        }
        _ => false,
    }
}

/// Whether a question shows, is required and can be filled in, given its own
/// logic. Actions apply in list order, so a later one wins.
pub fn resolve_logic(
    question: &Value,
    answers: &Map<String, Value>,
    today: &str,
) -> QuestionState {
    let mut state = QuestionState {
        visible: true,
        required: question
            .get("required")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        enabled: true,
    };
    let Some(logic) = question.get("logic").and_then(|l| l.as_object()) else {
        return state;
    };
    let Some(actions) = logic.get("actions").and_then(|a| a.as_array()) else {
        return state;
    };
    let matched = logic
        .get("conditions")
        .is_some_and(|c| evaluate_group(c, answers, today));
    for action in actions.iter().filter_map(|a| a.as_str()) {
        match action {
            "show" => state.visible = matched,
            "hide" if matched => state.visible = false,
            "require" if matched => state.required = true,
            "optional" if matched => state.required = false,
            "enable" => state.enabled = matched,
            "disable" if matched => state.enabled = false,
            _ => {}
        }
    }
    state
}

struct Page<'a> {
    section: Option<&'a Value>,
    items: Vec<&'a Value>,
}

fn split_pages<'a>(questions: &[&'a Value]) -> Vec<Page<'a>> {
    let mut pages = vec![Page {
        section: None,
        items: Vec::new(),
    }];
    for &question in questions {
        if question.get("type").and_then(|t| t.as_str()) == Some("section") {
            pages.push(Page {
                section: Some(question),
                items: Vec::new(),
            });
        } else if let Some(last) = pages.last_mut() {
            last.items.push(question);
        }
    }
    if pages.len() > 1 && pages[0].items.is_empty() {
        pages.remove(0);
    }
    pages
}

fn id_of(question: &Value) -> &str {
    question.get("id").and_then(|v| v.as_str()).unwrap_or("")
}

/// Where a page sends the respondent: a section id, `"submit"`, or `None`
/// for the next page in order. A routed answer beats the section's own
/// `afterSection`.
fn next_target(
    page: &Page<'_>,
    answers: &Map<String, Value>,
    states: &HashMap<String, QuestionState>,
) -> Option<String> {
    for item in &page.items {
        if !states.get(id_of(item)).is_some_and(|s| s.visible) {
            continue;
        }
        if !matches!(
            item.get("type").and_then(|t| t.as_str()),
            Some("choice") | Some("dropdown")
        ) {
            continue;
        }
        let (Some(routes), Some(answer)) = (
            item.get("routes").and_then(|r| r.as_object()),
            answers.get(id_of(item)).and_then(|a| a.as_str()),
        ) else {
            continue;
        };
        if let Some(target) = routes.get(answer).and_then(|t| t.as_str())
            && !target.is_empty()
        {
            return Some(target.to_string());
        }
    }
    page.section
        .and_then(|s| s.get("afterSection"))
        .and_then(|a| a.as_str())
        .filter(|a| !a.is_empty() && *a != "continue")
        .map(str::to_string)
}

/// The state of every block for these answers. A block on a page the
/// respondent never reaches is hidden and not required, and a hidden
/// block's answer does not count for later rules. A page is visited at most
/// once, so routing cannot loop.
pub fn compute_flow(
    questions: &[&Value],
    answers: &Map<String, Value>,
    today: &str,
) -> HashMap<String, QuestionState> {
    let pages = split_pages(questions);
    let mut states: HashMap<String, QuestionState> = questions
        .iter()
        .map(|q| (id_of(q).to_string(), UNREACHED))
        .collect();
    let mut effective = answers.clone();
    let mut visited: HashSet<usize> = HashSet::new();
    let mut index = 0usize;
    while index < pages.len() && visited.insert(index) {
        let page = &pages[index];
        let section_state = page
            .section
            .map(|section| resolve_logic(section, &effective, today));
        if section_state.is_some_and(|s| !s.visible) {
            index += 1;
            continue;
        }
        if let (Some(section), Some(state)) = (page.section, section_state) {
            states.insert(id_of(section).to_string(), state);
        }
        for item in &page.items {
            let mut state = resolve_logic(item, &effective, today);
            let layout = item
                .get("type")
                .and_then(|t| t.as_str())
                .is_some_and(is_layout_type);
            if layout {
                state.required = false;
            }
            if section_state.is_some_and(|s| !s.enabled) {
                state.enabled = false;
            }
            states.insert(id_of(item).to_string(), state);
            if !state.visible {
                effective.remove(id_of(item));
            }
        }
        match next_target(page, &effective, &states).as_deref() {
            Some("submit") => break,
            None => index += 1,
            Some(target) => {
                index = pages
                    .iter()
                    .position(|p| p.section.is_some_and(|s| id_of(s) == target))
                    .unwrap_or(index + 1);
            }
        }
    }
    states
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn eq(question: &str, value: &str) -> Value {
        json!({ "type": "condition", "questionId": question, "op": "equals", "value": value })
    }

    fn group(operator: &str, children: Vec<Value>) -> Value {
        json!({ "type": "group", "operator": operator, "children": children })
    }

    fn answers(value: Value) -> Map<String, Value> {
        value.as_object().cloned().unwrap()
    }

    const TODAY: &str = "2026-11-29";

    #[test]
    fn groups_join_with_and_or_or() {
        let a = answers(json!({ "a": "yes", "b": "no" }));
        let both = group("and", vec![eq("a", "yes"), eq("b", "no")]);
        let clash = group("and", vec![eq("a", "yes"), eq("b", "yes")]);
        let either = group("or", vec![eq("a", "no"), eq("b", "no")]);
        assert!(evaluate_group(&both, &a, TODAY));
        assert!(!evaluate_group(&clash, &a, TODAY));
        assert!(evaluate_group(&either, &a, TODAY));
        assert!(evaluate_group(&group("and", vec![]), &a, TODAY));
    }

    #[test]
    fn operators_follow_the_browser_rules() {
        let check = |op: &str, answer: Value, value: Value| {
            let cond = json!({ "type": "condition", "questionId": "q", "op": op, "value": value });
            evaluate_condition(&cond, Some(&answer), None, TODAY)
        };
        assert!(check("equals", json!(" Yes "), json!("yes")));
        assert!(check("not_equals", json!(""), json!("x")));
        assert!(check("contains", json!(["Red", "Blue"]), json!("red")));
        assert!(check("starts_with", json!("Hello"), json!("he")));
        assert!(check("length_greater", json!("abcd"), json!(3)));
        assert!(check("greater_than", json!("10"), json!(9)));
        assert!(!check("greater_than", json!(true), json!(0)));
        assert!(check("is_checked", json!(true), json!(null)));
        assert!(check("is_not_checked", json!("no"), json!(null)));
        assert!(check("before", json!("2026-01-01"), json!("2026-02-01")));
        assert!(check("within_days", json!("2026-11-30"), json!(2)));
        assert!(!check("within_days", json!("2026-12-30"), json!(2)));
        assert!(!check("nonsense", json!("x"), json!("x")));
    }

    #[test]
    fn day_numbers_reject_impossible_dates() {
        assert_eq!(day_number("1970-01-01"), Some(0));
        assert_eq!(day_number("1970-01-02"), Some(1));
        assert_eq!(day_number("2024-02-29").map(|d| d > 0), Some(true));
        assert_eq!(day_number("2026-02-29"), None);
        assert_eq!(day_number("2026-13-01"), None);
        assert_eq!(day_number("26-1-1"), None);
    }

    #[test]
    fn actions_show_hide_require_and_disable() {
        let rule = |actions: Value| {
            json!({ "logic": { "conditions": group("and", vec![eq("a", "yes")]), "actions": actions } })
        };
        let yes = answers(json!({ "a": "yes" }));
        let no = answers(json!({ "a": "no" }));
        assert!(resolve_logic(&rule(json!(["show"])), &yes, TODAY).visible);
        assert!(!resolve_logic(&rule(json!(["show"])), &no, TODAY).visible);
        assert!(!resolve_logic(&rule(json!(["hide"])), &yes, TODAY).visible);
        assert!(resolve_logic(&rule(json!(["require"])), &yes, TODAY).required);
        assert!(!resolve_logic(&rule(json!(["disable"])), &yes, TODAY).enabled);
        assert!(!resolve_logic(&rule(json!(["enable"])), &no, TODAY).enabled);
        let optional = json!({ "required": true, "logic": rule(json!(["optional"]))["logic"] });
        assert!(!resolve_logic(&optional, &yes, TODAY).required);
        assert_eq!(
            resolve_logic(&json!({ "required": true }), &no, TODAY),
            QuestionState {
                visible: true,
                required: true,
                enabled: true
            }
        );
    }

    fn flow_form() -> Vec<Value> {
        vec![
            json!({ "id": "q1", "type": "choice", "routes": { "Skip": "s3" } }),
            json!({ "id": "s2", "type": "section" }),
            json!({ "id": "q2", "type": "short_text", "required": true }),
            json!({ "id": "s3", "type": "section", "afterSection": "submit" }),
            json!({ "id": "q3", "type": "short_text", "required": true }),
            json!({ "id": "s4", "type": "section" }),
            json!({ "id": "q4", "type": "short_text", "required": true }),
        ]
    }

    #[test]
    fn routing_walks_jumps_and_stops_at_submit() {
        let form = flow_form();
        let list: Vec<&Value> = form.iter().collect();
        let go = compute_flow(&list, &answers(json!({ "q1": "Go" })), TODAY);
        assert!(go["q2"].visible && go["q3"].visible);
        assert!(!go["q4"].visible && !go["q4"].required);
        let skip = compute_flow(&list, &answers(json!({ "q1": "Skip" })), TODAY);
        assert!(!skip["q2"].visible && !skip["q2"].required);
        assert!(skip["q3"].visible);
    }

    #[test]
    fn a_hidden_section_is_passed_over() {
        let mut form = flow_form();
        form[1] = json!({
            "id": "s2", "type": "section",
            "logic": { "conditions": group("and", vec![eq("q1", "Never")]), "actions": ["show"] }
        });
        let list: Vec<&Value> = form.iter().collect();
        let flow = compute_flow(&list, &answers(json!({ "q1": "Go" })), TODAY);
        assert!(!flow["q2"].visible);
        assert!(flow["q3"].visible);
    }

    #[test]
    fn routing_that_loops_ends() {
        let form = vec![
            json!({ "id": "s1", "type": "section", "afterSection": "s2" }),
            json!({ "id": "a", "type": "short_text" }),
            json!({ "id": "s2", "type": "section", "afterSection": "s1" }),
            json!({ "id": "b", "type": "short_text" }),
        ];
        let list: Vec<&Value> = form.iter().collect();
        let flow = compute_flow(&list, &Map::new(), TODAY);
        assert!(flow["a"].visible && flow["b"].visible);
    }

    #[test]
    fn a_hidden_answer_does_not_trigger_later_rules() {
        let form = vec![
            json!({ "id": "q1", "type": "yes_no" }),
            json!({
                "id": "q2", "type": "short_text",
                "logic": { "conditions": group("and", vec![eq("q1", "no")]), "actions": ["hide"] }
            }),
            json!({
                "id": "q3", "type": "short_text",
                "logic": { "conditions": group("and", vec![eq("q2", "skip-me")]), "actions": ["hide"] }
            }),
        ];
        let list: Vec<&Value> = form.iter().collect();
        let flow = compute_flow(&list, &answers(json!({ "q1": "no", "q2": "skip-me" })), TODAY);
        assert!(!flow["q2"].visible);
        assert!(flow["q3"].visible);
    }

    #[test]
    fn layout_blocks_are_never_required() {
        let form = vec![json!({ "id": "h", "type": "heading", "required": true })];
        let list: Vec<&Value> = form.iter().collect();
        assert!(!compute_flow(&list, &Map::new(), TODAY)["h"].required);
    }
}
