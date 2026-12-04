//! Form logic on the server: condition groups, the actions a rule can take,
//! and section routing. This mirrors `luna/web/src/lib/formConditions.js`,
//! `formLogic.js`, `formRouting.js` and `formFlow.js`; change one and
//! change the other (`formFlow.vectors.json` is run by both). The respondent's browser hides questions for comfort,
//! and this module is what actually decides, so a hand-made request cannot
//! skip a required question or fill a hidden one.

use std::collections::{HashMap, HashSet};

use serde_json::{Map, Value};

/// Deepest nesting of condition groups that is evaluated; deeper is false.
const MAX_GROUP_DEPTH: usize = 8;

/// Blocks that show something but never take an answer.
const LAYOUT_TYPES: [&str; 7] = [
    "section",
    "text",
    "heading",
    "divider",
    "image",
    "video",
    "rich_text",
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
#[cfg(test)]
pub fn evaluate_group(node: &Value, answers: &Map<String, Value>, today: &str) -> bool {
    evaluate_node(node, answers, today, 0, None)
}

/// Decides whether a condition may read an answer; see `item_states`.
type CanRead<'a> = &'a dyn Fn(&str) -> bool;

/// The children of a group. The builder stores them under `items`; `children`
/// is read too so older stored groups keep working.
fn group_children(obj: &Map<String, Value>) -> &[Value] {
    obj.get("items")
        .and_then(|v| v.as_array())
        .or_else(|| obj.get("children").and_then(|v| v.as_array()))
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

fn evaluate_node(
    node: &Value,
    answers: &Map<String, Value>,
    today: &str,
    depth: usize,
    can_read: Option<CanRead<'_>>,
) -> bool {
    let Some(obj) = node.as_object() else {
        return false;
    };
    if depth > MAX_GROUP_DEPTH {
        return false;
    }
    match obj.get("type").and_then(|v| v.as_str()) {
        Some("group") => {
            let children = group_children(obj);
            if children.is_empty() {
                return true;
            }
            let test = |child: &Value| evaluate_node(child, answers, today, depth + 1, can_read);
            if obj.get("operator").and_then(|v| v.as_str()) == Some("or") {
                children.iter().any(test)
            } else {
                children.iter().all(test)
            }
        }
        Some("condition") => {
            let question = obj.get("questionId").and_then(|v| v.as_str());
            let other_id = obj
                .get("valueQuestionId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.is_empty());
            if let Some(gate) = can_read
                && (!question.is_some_and(gate) || other_id.is_some_and(|id| !gate(id)))
            {
                return false;
            }
            let other = other_id.and_then(|id| answers.get(id));
            evaluate_condition(node, answers.get(question.unwrap_or("")), other, today)
        }
        _ => false,
    }
}

/// Whether a question shows, is required and can be filled in, given its own
/// logic. Actions apply in list order, so a later one wins.
#[cfg(test)]
pub fn resolve_logic(question: &Value, answers: &Map<String, Value>, today: &str) -> QuestionState {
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
    apply_actions(
        &mut state.visible,
        &mut state.required,
        &mut state.enabled,
        actions,
        matched,
    );
    state
}

/// Apply a rule's actions in list order, so a later one wins.
fn apply_actions(
    visible: &mut bool,
    required: &mut bool,
    enabled: &mut bool,
    actions: &[Value],
    matched: bool,
) {
    for action in actions.iter().filter_map(|a| a.as_str()) {
        match action {
            "show" => *visible = matched,
            "hide" if matched => *visible = false,
            "require" if matched => *required = true,
            "optional" if matched => *required = false,
            "enable" => *enabled = matched,
            "disable" if matched => *enabled = false,
            _ => {}
        }
    }
}

/// Whether an item holds an answer, so a condition can read it.
fn is_input(item: &Value) -> bool {
    item.is_object()
        && !item
            .get("type")
            .and_then(|t| t.as_str())
            .is_some_and(is_layout_type)
}

/// The state of every item, keyed by id, in display order. Mirrors
/// `itemStates` in `formLogic.js`: a condition can only read an input item
/// that comes earlier and is still visible, and a hidden section hides every
/// item after it up to the next section. Page routing is applied on top by
/// `compute_flow`. `today` is `YYYY-MM-DD`.
///
/// `variables` holds the evaluated value of each variable (`v_...`), from
/// `formula::evaluate_variables`. A condition reads a variable from it, and a
/// variable is never blocked by order, because it is computed from every
/// answer. A variable with no value reads as an empty answer.
fn item_states(
    items: &[&Value],
    answers: &Map<String, Value>,
    variables: &HashMap<String, Value>,
    today: &str,
) -> HashMap<String, QuestionState> {
    // Variable ids (`v_`) and question ids (`q_`) never collide, so one scope holds both.
    let mut scope = answers.clone();
    for (id, value) in variables {
        scope.insert(id.clone(), value.clone());
    }
    let mut index_by_id: HashMap<&str, usize> = HashMap::new();
    for (index, item) in items.iter().enumerate() {
        if let Some(id) = item.get("id").and_then(|v| v.as_str()) {
            index_by_id.entry(id).or_insert(index);
        }
    }
    let mut visible: Vec<bool> = Vec::with_capacity(items.len());
    let mut result: HashMap<String, QuestionState> = HashMap::new();
    let mut section_hidden = false;
    for (index, item) in items.iter().enumerate() {
        let mut state = QuestionState {
            visible: true,
            required: item.get("required").and_then(|v| v.as_bool()) == Some(true),
            enabled: true,
        };
        let rule = item.get("logic").and_then(|l| l.as_object());
        if let Some(actions) = rule
            .and_then(|l| l.get("actions"))
            .and_then(|a| a.as_array())
        {
            let can_read = |id: &str| {
                variables.contains_key(id)
                    || index_by_id.get(id).is_some_and(|&earlier| {
                        earlier < index && visible[earlier] && is_input(items[earlier])
                    })
            };
            let matched = rule.and_then(|l| l.get("conditions")).is_some_and(|c| {
                evaluate_node(c, &scope, today, 0, Some(&can_read as CanRead<'_>))
            });
            apply_actions(
                &mut state.visible,
                &mut state.required,
                &mut state.enabled,
                actions,
                matched,
            );
        }
        if item.get("type").and_then(|t| t.as_str()) == Some("section") {
            section_hidden = !state.visible;
        } else if section_hidden {
            state.visible = false;
        }
        visible.push(state.visible);
        if let Some(id) = item.get("id").and_then(|v| v.as_str()) {
            result.insert(id.to_string(), state);
        }
    }
    result
}

/// One page of the form: the items from a section up to the next one. Page 0
/// holds the items before the first section and has no section.
struct Page<'a> {
    section: Option<&'a Value>,
    items: Vec<&'a Value>,
}

/// Mirrors `buildPages` in `formRouting.js`. Page 0 is always present.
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
    pages
}

fn id_of(question: &Value) -> &str {
    question.get("id").and_then(|v| v.as_str()).unwrap_or("")
}

fn is_visible(states: &HashMap<String, QuestionState>, item: &Value) -> bool {
    states.get(id_of(item)).is_none_or(|s| s.visible)
}

/// Whether a page takes part in the walk: its section is visible and at
/// least one of its items is.
fn is_active(page: &Page<'_>, states: &HashMap<String, QuestionState>) -> bool {
    if page.section.is_some_and(|s| !is_visible(states, s)) {
        return false;
    }
    page.items.iter().any(|item| is_visible(states, item))
}

/// Where a page sends the respondent.
enum Target {
    Submit,
    Continue,
    Page(usize),
}

/// Mirrors `toTarget` in `formRouting.js`: a missing target, or one that
/// names no page, counts as continue.
fn to_target(pages: &[Page<'_>], value: Option<&str>) -> Target {
    match value {
        Some("submit") => Target::Submit,
        None | Some("continue") | Some("") => Target::Continue,
        Some(id) => pages
            .iter()
            .position(|p| p.section.is_some_and(|s| id_of(s) == id))
            .map_or(Target::Continue, Target::Page),
    }
}

/// The first visible choice or dropdown on a page whose answer has a route.
/// A routed answer beats the section's own `afterSection`.
fn resolve_page(
    pages: &[Page<'_>],
    index: usize,
    answers: &Map<String, Value>,
    states: &HashMap<String, QuestionState>,
) -> Target {
    let page = &pages[index];
    for item in &page.items {
        if !is_visible(states, item) {
            continue;
        }
        if !matches!(
            item.get("type").and_then(|t| t.as_str()),
            Some("choice") | Some("dropdown")
        ) {
            continue;
        }
        let (Some(routes), Some(answer)) = (
            item.get("config")
                .and_then(|c| c.get("routes"))
                .and_then(|r| r.as_object()),
            answers.get(id_of(item)).and_then(|a| a.as_str()),
        ) else {
            continue;
        };
        if answer.is_empty() {
            continue;
        }
        if let Some(target) = routes.get(answer).and_then(|t| t.as_str()) {
            return to_target(pages, Some(target));
        }
    }
    match page.section {
        None => Target::Continue,
        Some(section) => to_target(pages, section.get("afterSection").and_then(|a| a.as_str())),
    }
}

/// Mirrors `nextPageIndex` in `formRouting.js`: the page after `from`, or
/// `None` for submit. Inactive pages are skipped, and a walk that keeps
/// cycling through them ends with submit.
fn next_page_index(
    pages: &[Page<'_>],
    from: usize,
    answers: &Map<String, Value>,
    states: &HashMap<String, QuestionState>,
) -> Option<usize> {
    let mut index = from;
    for _ in 0..=pages.len() {
        if index >= pages.len() {
            return None;
        }
        index = match resolve_page(pages, index, answers, states) {
            Target::Submit => return None,
            Target::Continue => index + 1,
            Target::Page(target) => target,
        };
        if index >= pages.len() {
            return None;
        }
        if is_active(&pages[index], states) {
            return Some(index);
        }
    }
    None
}

/// Mirrors `reachablePages` in `formRouting.js`: the active pages the
/// respondent can walk to from page 0, stopping at submit or a loop.
fn reachable_pages(
    pages: &[Page<'_>],
    answers: &Map<String, Value>,
    states: &HashMap<String, QuestionState>,
) -> HashSet<usize> {
    let mut reachable = HashSet::new();
    let mut visited = HashSet::new();
    let mut current = 0usize;
    for _ in 0..=pages.len() {
        if !visited.insert(current) {
            break;
        }
        if is_active(&pages[current], states) {
            reachable.insert(current);
        }
        match next_page_index(pages, current, answers, states) {
            Some(next) if !visited.contains(&next) => current = next,
            _ => break,
        }
    }
    reachable
}

/// The ids of every block (section or item) on a page the respondent could
/// have visited for these answers. Pages with a hidden section or no visible
/// item are skipped, and the walk follows the same rules as `reachablePages`
/// in `formRouting.js`. Blocks on other pages are left out, so the server
/// never requires an answer the respondent could not be asked for.
pub(super) fn reachable_item_ids(
    items: &[&Value],
    answers: &Map<String, Value>,
    states: &HashMap<String, QuestionState>,
) -> HashSet<String> {
    let pages = split_pages(items);
    let reachable = reachable_pages(&pages, answers, states);
    pages
        .iter()
        .enumerate()
        .filter(|(index, _)| reachable.contains(index))
        .flat_map(|(_, page)| page.section.into_iter().chain(page.items.iter().copied()))
        .map(|block| id_of(block).to_string())
        .collect()
}

/// The state of every block for these answers. Mirrors `computeFlow` in
/// `formFlow.js`: `item_states` first, then page routing. A block on a page
/// the respondent never reaches is hidden, not required and disabled, and a
/// layout block is never required. `variables` holds the evaluated value of each variable.
pub fn compute_flow(
    questions: &[&Value],
    answers: &Map<String, Value>,
    variables: &HashMap<String, Value>,
    today: &str,
) -> HashMap<String, QuestionState> {
    let mut states = item_states(questions, answers, variables, today);
    let reachable = reachable_item_ids(questions, answers, &states);
    for block in questions {
        let id = id_of(block).to_string();
        if !reachable.contains(&id) {
            states.insert(id, UNREACHED);
        } else if block
            .get("type")
            .and_then(|t| t.as_str())
            .is_some_and(is_layout_type)
            && let Some(state) = states.get_mut(&id)
        {
            state.required = false;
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
        let rule = |actions: Value| json!({ "logic": { "conditions": group("and", vec![eq("a", "yes")]), "actions": actions } });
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
            json!({ "id": "q1", "type": "choice", "config": { "routes": { "Skip": "s3" } } }),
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
        let go = compute_flow(
            &list,
            &answers(json!({ "q1": "Go" })),
            &HashMap::new(),
            TODAY,
        );
        assert!(go["q2"].visible && go["q3"].visible);
        assert!(!go["q4"].visible && !go["q4"].required);
        let skip = compute_flow(
            &list,
            &answers(json!({ "q1": "Skip" })),
            &HashMap::new(),
            TODAY,
        );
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
        let flow = compute_flow(
            &list,
            &answers(json!({ "q1": "Go" })),
            &HashMap::new(),
            TODAY,
        );
        assert!(!flow["q2"].visible);
        assert!(flow["q3"].visible);
    }

    #[test]
    fn routing_that_loops_ends() {
        let form = [
            json!({ "id": "s1", "type": "section", "afterSection": "s2" }),
            json!({ "id": "a", "type": "short_text" }),
            json!({ "id": "s2", "type": "section", "afterSection": "s1" }),
            json!({ "id": "b", "type": "short_text" }),
        ];
        let list: Vec<&Value> = form.iter().collect();
        let flow = compute_flow(&list, &Map::new(), &HashMap::new(), TODAY);
        assert!(flow["a"].visible && flow["b"].visible);
    }

    #[test]
    fn a_hidden_answer_does_not_trigger_later_rules() {
        let form = [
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
        let flow = compute_flow(
            &list,
            &answers(json!({ "q1": "no", "q2": "skip-me" })),
            &HashMap::new(),
            TODAY,
        );
        assert!(!flow["q2"].visible);
        assert!(flow["q3"].visible);
    }

    fn items_group(operator: &str, items: Vec<Value>) -> Value {
        json!({ "type": "group", "operator": operator, "items": items })
    }

    fn rule(conditions: Value, actions: Value) -> Value {
        json!({ "conditions": conditions, "actions": actions })
    }

    fn states(form: &[Value], given: Value) -> HashMap<String, QuestionState> {
        let list: Vec<&Value> = form.iter().collect();
        item_states(&list, &answers(given), &HashMap::new(), TODAY)
    }

    #[test]
    fn groups_read_items_and_nest() {
        let a = answers(json!({ "a": "yes", "b": "no" }));
        let inner = items_group("or", vec![eq("a", "no"), eq("b", "no")]);
        let outer = items_group("and", vec![eq("a", "yes"), inner]);
        assert!(evaluate_group(&outer, &a, TODAY));
        assert!(evaluate_group(&items_group("and", vec![]), &a, TODAY));
        let mut deep = eq("a", "yes");
        for _ in 0..9 {
            deep = items_group("and", vec![deep]);
        }
        assert!(!evaluate_group(&deep, &a, TODAY));
        assert!(!evaluate_group(&json!({ "type": "other" }), &a, TODAY));
    }

    #[test]
    fn every_operator_has_a_case() {
        let check = |op: &str, answer: Value, value: Value| {
            let cond = json!({ "type": "condition", "questionId": "q", "op": op, "value": value });
            evaluate_condition(&cond, Some(&answer), None, TODAY)
        };
        assert!(check("not_contains", json!(["Red"]), json!("blue")));
        assert!(!check("not_contains", json!(["Red"]), json!("red")));
        assert!(check("ends_with", json!("Hello"), json!("LO")));
        assert!(check("is_empty", json!("  "), json!(null)));
        assert!(check("is_not_empty", json!(["a"]), json!(null)));
        assert!(check("length_equals", json!("abc"), json!(3)));
        assert!(check("length_less", json!(["a"]), json!(2)));
        assert!(check("less_than", json!(3), json!(5)));
        assert!(check("greater_equal", json!(5), json!(5)));
        assert!(check("less_equal", json!("5"), json!(5)));
        assert!(check("after", json!("2026-03-01"), json!("2026-02-01")));
        assert!(check(
            "on_or_before",
            json!("2026-02-01"),
            json!("2026-02-01")
        ));
        assert!(check(
            "on_or_after",
            json!("2026-02-01"),
            json!("2026-02-01")
        ));
        assert!(!check("before", json!(""), json!("2026-02-01")));
        assert!(!check("is_checked", json!(["yes"]), json!(null)));
        assert!(check("is_checked", json!("Yes"), json!(null)));
    }

    #[test]
    fn a_condition_can_compare_against_another_answer() {
        let cond = json!({
            "type": "condition", "questionId": "a", "op": "equals", "valueQuestionId": "b"
        });
        let same = answers(json!({ "a": "X", "b": "x" }));
        assert!(evaluate_group(&cond, &same, TODAY));
        let other = answers(json!({ "a": "X", "b": "y" }));
        assert!(!evaluate_group(&cond, &other, TODAY));
    }

    #[test]
    fn item_states_show_means_only_when() {
        let form = vec![
            json!({ "id": "q1", "type": "short_text" }),
            json!({
                "id": "q2", "type": "short_text",
                "logic": rule(items_group("and", vec![eq("q1", "yes")]), json!(["show"]))
            }),
        ];
        assert!(states(&form, json!({ "q1": "yes" }))["q2"].visible);
        assert!(!states(&form, json!({ "q1": "no" }))["q2"].visible);
    }

    #[test]
    fn item_states_enable_require_and_optional() {
        let form = vec![
            json!({ "id": "q1", "type": "short_text" }),
            json!({
                "id": "q2", "type": "short_text", "required": true,
                "logic": rule(items_group("and", vec![eq("q1", "yes")]), json!(["enable", "optional"]))
            }),
            json!({
                "id": "q3", "type": "short_text",
                "logic": rule(items_group("and", vec![eq("q1", "yes")]), json!(["require"]))
            }),
        ];
        let on = states(&form, json!({ "q1": "yes" }));
        assert!(on["q2"].enabled && !on["q2"].required && on["q3"].required);
        let off = states(&form, json!({ "q1": "no" }));
        assert!(!off["q2"].enabled && off["q2"].required && !off["q3"].required);
    }

    #[test]
    fn item_states_trigger_must_be_an_earlier_input() {
        let form = vec![
            json!({
                "id": "q1", "type": "short_text",
                "logic": rule(items_group("and", vec![eq("q2", "x")]), json!(["show"]))
            }),
            json!({ "id": "q2", "type": "short_text" }),
            json!({ "id": "h", "type": "heading" }),
            json!({
                "id": "q3", "type": "short_text",
                "logic": rule(items_group("and", vec![eq("h", "x")]), json!(["show"]))
            }),
            json!({
                "id": "q4", "type": "short_text",
                "logic": rule(items_group("and", vec![eq("missing", "x")]), json!(["show"]))
            }),
        ];
        let got = states(&form, json!({ "q2": "x", "h": "x", "missing": "x" }));
        assert!(!got["q1"].visible && !got["q3"].visible && !got["q4"].visible);
    }

    #[test]
    fn item_states_a_hidden_trigger_cannot_fire() {
        let form = vec![
            json!({ "id": "q1", "type": "short_text" }),
            json!({
                "id": "q2", "type": "short_text",
                "logic": rule(items_group("and", vec![eq("q1", "no")]), json!(["hide"]))
            }),
            json!({
                "id": "q3", "type": "short_text",
                "logic": rule(items_group("and", vec![eq("q2", "x")]), json!(["hide"]))
            }),
        ];
        let got = states(&form, json!({ "q1": "no", "q2": "x" }));
        assert!(!got["q2"].visible);
        assert!(got["q3"].visible);
    }

    #[test]
    fn item_states_a_hidden_section_hides_until_the_next_section() {
        let form = vec![
            json!({ "id": "q1", "type": "short_text" }),
            json!({
                "id": "s1", "type": "section",
                "logic": rule(items_group("and", vec![eq("q1", "go")]), json!(["show"]))
            }),
            json!({ "id": "q2", "type": "short_text" }),
            json!({ "id": "s2", "type": "section" }),
            json!({ "id": "q3", "type": "short_text" }),
        ];
        let hidden = states(&form, json!({ "q1": "stop" }));
        assert!(!hidden["s1"].visible && !hidden["q2"].visible);
        assert!(hidden["s2"].visible && hidden["q3"].visible);
        let shown = states(&form, json!({ "q1": "go" }));
        assert!(shown["s1"].visible && shown["q2"].visible);
    }

    #[test]
    fn layout_blocks_are_never_required() {
        let form = [json!({ "id": "h", "type": "heading", "required": true })];
        let list: Vec<&Value> = form.iter().collect();
        assert!(!compute_flow(&list, &Map::new(), &HashMap::new(), TODAY)["h"].required);
    }

    #[test]
    fn flow_matches_the_shared_vectors() {
        let vectors: Vec<Value> = serde_json::from_str(include_str!(
            "../../../../../web/src/lib/formFlow.vectors.json"
        ))
        .unwrap();
        for case in vectors {
            let questions = case["questions"].as_array().unwrap();
            let list: Vec<&Value> = questions.iter().collect();
            let given = case["answers"].as_object().unwrap();
            let defs: Vec<Value> = case
                .get("variables")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let variables = super::super::formula::evaluate_variables(&defs, given, TODAY);
            let flow = compute_flow(&list, given, &variables, TODAY);
            for (id, want) in case["expect"].as_object().unwrap() {
                let want: Vec<bool> = want
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|v| v.as_bool().unwrap())
                    .collect();
                let got = flow[id.as_str()];
                assert_eq!(
                    (got.visible, got.required, got.enabled),
                    (want[0], want[1], want[2]),
                    "{} / {}",
                    case["name"],
                    id
                );
            }
        }
    }

    #[test]
    fn a_variable_with_no_value_reads_as_an_empty_answer() {
        let form = vec![
            json!({ "id": "q1", "type": "short_text" }),
            json!({
                "id": "q2", "type": "short_text", "required": true,
                "logic": rule(items_group("and", vec![eq("v_total", "5")]), json!(["hide"]))
            }),
            json!({
                "id": "q3", "type": "short_text",
                "logic": rule(items_group("and", vec![eq("v_total", "5")]), json!(["show"]))
            }),
        ];
        let got = states(&form, json!({ "q1": "x" }));
        assert!(got["q2"].visible && got["q2"].required);
        assert!(!got["q3"].visible);
    }

    #[test]
    fn a_rule_driven_by_a_variable() {
        let form = [
            json!({ "id": "q1", "type": "short_text" }),
            json!({
                "id": "q2", "type": "short_text",
                "logic": rule(
                    items_group("and", vec![json!({
                        "type": "condition", "questionId": "v_total",
                        "op": "greater_than", "value": 3
                    })]),
                    json!(["show", "require"])
                )
            }),
        ];
        let list: Vec<&Value> = form.iter().collect();
        let mut variables = HashMap::new();
        variables.insert("v_total".to_string(), json!(5));
        let big = item_states(&list, &Map::new(), &variables, TODAY);
        assert!(big["q2"].visible && big["q2"].required);
        variables.insert("v_total".to_string(), json!(1));
        let small = item_states(&list, &Map::new(), &variables, TODAY);
        assert!(!small["q2"].visible && !small["q2"].required);
    }

    fn route_text(id: &str) -> Value {
        json!({ "id": id, "type": "short_text" })
    }

    fn route_section(id: &str, after: Option<&str>) -> Value {
        match after {
            Some(target) => json!({ "id": id, "type": "section", "afterSection": target }),
            None => json!({ "id": id, "type": "section" }),
        }
    }

    fn route_choice(id: &str, routes: Value) -> Value {
        json!({ "id": id, "type": "choice", "config": { "routes": routes } })
    }

    /// Show an item only when `question` equals `value`.
    fn shown_when(mut item: Value, question: &str, value: &str) -> Value {
        item["logic"] = json!({
            "conditions": group("and", vec![eq(question, value)]),
            "actions": ["show"]
        });
        item
    }

    /// The reachable block ids for a form and answers, sorted.
    fn reachable_ids(form: &[Value], given: Value) -> Vec<String> {
        let list: Vec<&Value> = form.iter().collect();
        let given = answers(given);
        let states = item_states(&list, &given, &HashMap::new(), TODAY);
        let mut ids: Vec<String> = reachable_item_ids(&list, &given, &states)
            .into_iter()
            .collect();
        ids.sort();
        ids
    }

    fn sorted(ids: &[&str]) -> Vec<String> {
        let mut out: Vec<String> = ids.iter().map(|id| id.to_string()).collect();
        out.sort();
        out
    }

    #[test]
    fn reachable_with_no_sections_is_every_item() {
        let form = vec![route_text("a"), route_text("b")];
        assert_eq!(reachable_ids(&form, json!({})), sorted(&["a", "b"]));
    }

    #[test]
    fn reachable_includes_page_zero_and_each_section_block() {
        let form = vec![route_text("a"), route_section("s1", None), route_text("b")];
        assert_eq!(reachable_ids(&form, json!({})), sorted(&["a", "s1", "b"]));
    }

    #[test]
    fn reachable_stops_at_submit() {
        let form = vec![
            route_text("q1"),
            route_section("s1", Some("submit")),
            route_text("q2"),
            route_section("s2", None),
            route_text("q3"),
        ];
        assert_eq!(reachable_ids(&form, json!({})), sorted(&["q1", "s1", "q2"]));
    }

    #[test]
    fn reachable_follows_a_forward_jump() {
        let form = vec![
            route_text("q1"),
            route_section("s1", Some("s3")),
            route_text("q2"),
            route_section("s2", None),
            route_text("q3"),
            route_section("s3", None),
            route_text("q4"),
        ];
        assert_eq!(
            reachable_ids(&form, json!({})),
            sorted(&["q1", "s1", "q2", "s3", "q4"])
        );
    }

    #[test]
    fn reachable_follows_a_backward_jump_and_stops_at_the_loop() {
        let form = vec![
            route_text("q1"),
            route_section("s1", None),
            route_text("q2"),
            route_section("s2", Some("s1")),
            route_text("q3"),
        ];
        assert_eq!(
            reachable_ids(&form, json!({})),
            sorted(&["q1", "s1", "q2", "s2", "q3"])
        );
    }

    #[test]
    fn reachable_treats_a_missing_section_target_as_continue() {
        let form = vec![
            route_text("q1"),
            route_section("s1", Some("gone")),
            route_text("q2"),
            route_section("s2", None),
            route_text("q3"),
        ];
        assert_eq!(
            reachable_ids(&form, json!({})),
            sorted(&["q1", "s1", "q2", "s2", "q3"])
        );
        let short = vec![
            route_text("q1"),
            route_section("s1", Some("gone")),
            route_text("q2"),
        ];
        assert_eq!(
            reachable_ids(&short, json!({})),
            sorted(&["q1", "s1", "q2"])
        );
    }

    #[test]
    fn reachable_follows_an_answer_route() {
        let form = vec![
            route_choice("c1", json!({ "Yes": "s3", "No": "submit" })),
            route_section("s1", None),
            route_text("q2"),
            route_section("s2", None),
            route_text("q3"),
            route_section("s3", None),
            route_text("q4"),
        ];
        assert_eq!(
            reachable_ids(&form, json!({ "c1": "Yes" })),
            sorted(&["c1", "s3", "q4"])
        );
        assert_eq!(reachable_ids(&form, json!({ "c1": "No" })), sorted(&["c1"]));
    }

    #[test]
    fn reachable_ignores_a_route_on_a_hidden_question() {
        let form = vec![
            shown_when(
                route_choice("c1", json!({ "Yes": "submit" })),
                "q0",
                "never",
            ),
            route_section("s1", None),
            route_text("q2"),
        ];
        // Page 0 holds only the hidden question, so it is skipped and the
        // person continues to s1 as if the route were not there.
        assert_eq!(
            reachable_ids(&form, json!({ "c1": "Yes" })),
            sorted(&["s1", "q2"])
        );
    }

    #[test]
    fn reachable_treats_a_route_to_a_missing_section_as_continue() {
        let form = vec![
            route_choice("c1", json!({ "Yes": "gone" })),
            route_section("s1", None),
            route_text("q2"),
            route_section("s2", None),
            route_text("q3"),
        ];
        assert_eq!(
            reachable_ids(&form, json!({ "c1": "Yes" })),
            sorted(&["c1", "s1", "q2", "s2", "q3"])
        );
    }

    #[test]
    fn reachable_passes_over_a_hidden_section() {
        let form = vec![
            route_text("q0"),
            shown_when(route_section("s1", None), "q0", "yes"),
            route_text("qa"),
            route_section("s2", None),
            route_text("qb"),
        ];
        assert_eq!(reachable_ids(&form, json!({})), sorted(&["q0", "s2", "qb"]));
        assert_eq!(
            reachable_ids(&form, json!({ "q0": "yes" })),
            sorted(&["q0", "s1", "qa", "s2", "qb"])
        );
    }

    #[test]
    fn reachable_skips_an_empty_section_page() {
        let form = vec![
            route_text("q0"),
            route_section("s1", None),
            route_section("s2", None),
            route_text("qb"),
        ];
        assert_eq!(reachable_ids(&form, json!({})), sorted(&["q0", "s2", "qb"]));
    }

    #[test]
    fn reachable_does_not_count_a_page_whose_items_are_all_hidden() {
        let form = vec![
            route_text("q0"),
            route_section("s1", None),
            shown_when(route_text("qa"), "q0", "yes"),
            route_section("s2", None),
            route_text("qb"),
        ];
        assert_eq!(reachable_ids(&form, json!({})), sorted(&["q0", "s2", "qb"]));
    }

    #[test]
    fn reachable_ends_when_empty_pages_cycle() {
        let form = vec![
            route_text("q0"),
            route_section("s1", Some("s2")),
            route_section("s2", Some("s1")),
        ];
        assert_eq!(reachable_ids(&form, json!({})), sorted(&["q0"]));
    }

    #[test]
    fn reachable_ends_when_a_route_points_back_to_the_same_page() {
        let form = vec![
            route_text("q0"),
            route_section("s1", None),
            route_choice("c1", json!({ "Yes": "s1" })),
            route_section("s2", None),
            route_text("q2"),
        ];
        assert_eq!(
            reachable_ids(&form, json!({ "c1": "Yes" })),
            sorted(&["q0", "s1", "c1"])
        );
    }

    #[test]
    fn compute_flow_hides_and_unrequires_blocks_on_unreached_pages() {
        let form = [
            route_choice("c1", json!({ "No": "submit" })),
            route_section("s1", None),
            json!({ "id": "q1", "type": "short_text", "required": true }),
        ];
        let list: Vec<&Value> = form.iter().collect();
        let flow = compute_flow(
            &list,
            &answers(json!({ "c1": "No" })),
            &HashMap::new(),
            TODAY,
        );
        assert!(!flow["s1"].visible && !flow["s1"].required && !flow["s1"].enabled);
        assert!(!flow["q1"].visible && !flow["q1"].required && !flow["q1"].enabled);
        assert!(flow["c1"].visible);
    }
}
