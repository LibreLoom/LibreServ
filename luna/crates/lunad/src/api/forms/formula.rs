//! Formula language for computed variables, conditions, text blocks and payment amounts.
//!
//! Rust mirror of `luna/web/src/lib/formFormula.js`. A hand-written tokenizer feeds a
//! recursive-descent parser, and nothing here evaluates code. The JS file and this file must
//! agree on every case in `luna/web/src/lib/formFormula.vectors.json`, which the test at the
//! bottom of this file runs.
//!
//! Grammar, lowest precedence first:
//!   `||` -> `&&` -> `== != < <= > >=` -> `+ -` -> `* / %` -> unary `- !` -> numbers, strings,
//!   true/false, `{q_...}` and `{v_...}` references, (parentheses) and function calls.

// Nothing calls into this module yet; the forms handlers wire it in later.
#![allow(dead_code)]

use std::collections::{HashMap, HashSet};

use serde_json::{Map, Value};

const TWO_CHAR_OPS: [&str; 6] = ["<=", ">=", "==", "!=", "&&", "||"];

/// Token payload. `Op` holds the operator text, so the parser compares against literals.
#[derive(Debug, Clone, PartialEq)]
enum Kind {
    Num(f64),
    Str(String),
    Bool(bool),
    Ref(String),
    Word(String),
    Op(&'static str),
}

/// `pos` is 1-based and counted in characters from the start of the formula.
#[derive(Debug, Clone)]
struct Token {
    kind: Kind,
    pos: usize,
}

impl Token {
    /// The text a message shows for this token, the way the JS template literal prints it.
    fn text(&self) -> String {
        match &self.kind {
            Kind::Num(n) => js_number_string(*n),
            Kind::Str(s) | Kind::Ref(s) | Kind::Word(s) => s.clone(),
            Kind::Bool(b) => b.to_string(),
            Kind::Op(op) => (*op).to_string(),
        }
    }
}

/// Functions with their argument counts. Both counts are checked at parse time.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Func {
    Sum,
    Min,
    Max,
    Round,
    Floor,
    Ceil,
    Abs,
    If,
    Concat,
    Len,
    Number,
    Text,
    Today,
}

/// Returns the function and its `(min, max)` argument counts. `usize::MAX` means no upper limit.
fn lookup_function(name: &str) -> Option<(Func, usize, usize)> {
    Some(match name {
        "sum" => (Func::Sum, 1, usize::MAX),
        "min" => (Func::Min, 1, usize::MAX),
        "max" => (Func::Max, 1, usize::MAX),
        "round" => (Func::Round, 1, 2),
        "floor" => (Func::Floor, 1, 1),
        "ceil" => (Func::Ceil, 1, 1),
        "abs" => (Func::Abs, 1, 1),
        "if" => (Func::If, 3, 3),
        "concat" => (Func::Concat, 0, usize::MAX),
        "len" => (Func::Len, 1, 1),
        "number" => (Func::Number, 1, 1),
        "text" => (Func::Text, 1, 1),
        "today" => (Func::Today, 0, 0),
        _ => return None,
    })
}

#[derive(Debug, Clone)]
enum Node {
    Num(f64),
    Str(String),
    Bool(bool),
    Ref(String),
    Unary {
        op: &'static str,
        arg: Box<Node>,
    },
    Binary {
        op: &'static str,
        left: Box<Node>,
        right: Box<Node>,
    },
    Call {
        func: Func,
        args: Vec<Node>,
    },
}

/// A parsed formula plus the `{...}` references it reads, in first-seen order.
type Parsed = Result<(Node, Vec<String>), String>;

fn at(pos: usize) -> String {
    format!("near position {pos}")
}

fn finite_or_zero(n: f64) -> f64 {
    // Adding 0.0 turns -0.0 into 0.0.
    if n.is_finite() { n + 0.0 } else { 0.0 }
}

/// Returns the token length of a number starting at `start`, or None when no number starts there.
/// Matches `\d+(?:\.\d+)?|\.\d+`.
fn number_end(chars: &[char], start: usize) -> Option<usize> {
    let digits_from = |mut j: usize| {
        while j < chars.len() && chars[j].is_ascii_digit() {
            j += 1;
        }
        j
    };
    let first = *chars.get(start)?;
    if first.is_ascii_digit() {
        let mut end = digits_from(start);
        if chars.get(end) == Some(&'.') && chars.get(end + 1).is_some_and(|c| c.is_ascii_digit()) {
            end = digits_from(end + 1);
        }
        Some(end)
    } else if first == '.' && chars.get(start + 1).is_some_and(|c| c.is_ascii_digit()) {
        Some(digits_from(start + 1))
    } else {
        None
    }
}

/// `{q_...}` or `{v_...}` with letters, digits, `_` or `-` after the prefix.
fn is_ref_name(name: &str) -> bool {
    let b = name.as_bytes();
    b.len() >= 3
        && matches!(b[0], b'q' | b'v')
        && b[1] == b'_'
        && b[2..]
            .iter()
            .all(|&c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}

fn one_char_op(c: char) -> Option<&'static str> {
    Some(match c {
        '<' => "<",
        '>' => ">",
        '+' => "+",
        '-' => "-",
        '*' => "*",
        '/' => "/",
        '%' => "%",
        '!' => "!",
        '(' => "(",
        ')' => ")",
        ',' => ",",
        _ => return None,
    })
}

fn tokenize(src: &str) -> Result<Vec<Token>, String> {
    let chars: Vec<char> = src.chars().collect();
    let len = chars.len();
    let mut tokens = Vec::new();
    let mut i = 0;
    while i < len {
        let c = chars[i];
        let pos = i + 1;
        if c.is_whitespace() {
            i += 1;
            continue;
        }
        if c == '"' {
            let mut j = i + 1;
            let mut out = String::new();
            loop {
                if j >= len {
                    return Err(format!("Check the quotes {}.", at(pos)));
                }
                let ch = chars[j];
                if ch == '"' {
                    break;
                }
                if ch == '\\' {
                    match chars.get(j + 1) {
                        Some(&next) if next == '"' || next == '\\' => {
                            out.push(next);
                            j += 2;
                            continue;
                        }
                        _ => return Err(format!("Check the backslash {}.", at(j + 1))),
                    }
                }
                out.push(ch);
                j += 1;
            }
            tokens.push(Token {
                kind: Kind::Str(out),
                pos,
            });
            i = j + 1;
            continue;
        }
        if let Some(end) = number_end(&chars, i) {
            let text: String = chars[i..end].iter().collect();
            let value = text.parse::<f64>().unwrap_or(0.0);
            tokens.push(Token {
                kind: Kind::Num(value),
                pos,
            });
            i = end;
            continue;
        }
        if c == '{' {
            let end = match chars[i..].iter().position(|&ch| ch == '}') {
                Some(offset) => i + offset,
                None => return Err(format!("Check the braces {}.", at(pos))),
            };
            let name: String = chars[i + 1..end].iter().collect();
            if !is_ref_name(&name) {
                return Err(format!("Check the reference {{{name}}} {}.", at(pos)));
            }
            tokens.push(Token {
                kind: Kind::Ref(name),
                pos,
            });
            i = end + 1;
            continue;
        }
        if c.is_ascii_alphabetic() || c == '_' {
            let mut end = i + 1;
            while end < len && (chars[end].is_ascii_alphanumeric() || chars[end] == '_') {
                end += 1;
            }
            let word: String = chars[i..end].iter().collect();
            let kind = match word.to_ascii_lowercase().as_str() {
                "true" => Kind::Bool(true),
                "false" => Kind::Bool(false),
                _ => Kind::Word(word),
            };
            tokens.push(Token { kind, pos });
            i = end;
            continue;
        }
        if i + 1 < len {
            let two: String = chars[i..i + 2].iter().collect();
            if let Some(&op) = TWO_CHAR_OPS.iter().find(|&&op| op == two.as_str()) {
                tokens.push(Token {
                    kind: Kind::Op(op),
                    pos,
                });
                i += 2;
                continue;
            }
        }
        if let Some(op) = one_char_op(c) {
            tokens.push(Token {
                kind: Kind::Op(op),
                pos,
            });
            i += 1;
            continue;
        }
        return Err(format!("Check the symbol \"{c}\" {}.", at(pos)));
    }
    Ok(tokens)
}

fn plural(n: usize) -> &'static str {
    if n == 1 { "value" } else { "values" }
}

fn arity_message(name: &str, min: usize, max: usize, pos: usize) -> String {
    let loc = at(pos);
    if max == 0 {
        return format!("{name} takes no values {loc}.");
    }
    if min == max {
        return format!("{name} takes {min} {} {loc}.", plural(min));
    }
    if max == usize::MAX {
        return format!("{name} needs at least {min} {} {loc}.", plural(min));
    }
    format!("{name} takes {min} or {max} values {loc}.")
}

struct Parser {
    tokens: Vec<Token>,
    index: usize,
    refs: Vec<String>,
    /// How many brackets, calls and prefix operators the parser is inside.
    depth: usize,
}

/// Deepest nesting a formula may have. Formulas come from the form file and
/// run on the server, so a pile of `(((` or `!!!` must be refused before it
/// can use up the stack.
const MAX_DEPTH: usize = 64;
/// Most tokens a formula may have, which also bounds how deep a long chain
/// like `1+1+1+...` grows.
const MAX_TOKENS: usize = 2000;
const TOO_COMPLEX: &str = "This formula is too long or nested too deeply.";

type PResult = Result<Node, String>;

impl Parser {
    fn peek(&self) -> Option<&Token> {
        self.tokens.get(self.index)
    }

    fn peek_op(&self, ops: &[&str]) -> Option<&'static str> {
        match self.peek() {
            Some(Token {
                kind: Kind::Op(op), ..
            }) if ops.contains(op) => Some(*op),
            _ => None,
        }
    }

    fn is_op(&self, ops: &[&str]) -> bool {
        self.peek_op(ops).is_some()
    }

    /// One left-associative level of binary operators.
    fn parse_binary(&mut self, ops: &[&str], operand: fn(&mut Parser) -> PResult) -> PResult {
        let mut left = operand(self)?;
        while let Some(op) = self.peek_op(ops) {
            self.index += 1;
            let right = operand(self)?;
            left = Node::Binary {
                op,
                left: Box::new(left),
                right: Box::new(right),
            };
        }
        Ok(left)
    }

    fn parse_or(&mut self) -> PResult {
        self.enter()?;
        let result = self.parse_binary(&["||"], Parser::parse_and);
        self.depth -= 1;
        result
    }

    fn enter(&mut self) -> Result<(), String> {
        if self.depth >= MAX_DEPTH {
            return Err(TOO_COMPLEX.to_string());
        }
        self.depth += 1;
        Ok(())
    }

    fn parse_and(&mut self) -> PResult {
        self.parse_binary(&["&&"], Parser::parse_compare)
    }

    fn parse_compare(&mut self) -> PResult {
        self.parse_binary(&["==", "!=", "<", "<=", ">", ">="], Parser::parse_additive)
    }

    fn parse_additive(&mut self) -> PResult {
        self.parse_binary(&["+", "-"], Parser::parse_multiplicative)
    }

    fn parse_multiplicative(&mut self) -> PResult {
        self.parse_binary(&["*", "/", "%"], Parser::parse_unary)
    }

    fn parse_unary(&mut self) -> PResult {
        if let Some(op) = self.peek_op(&["-", "!"]) {
            self.index += 1;
            self.enter()?;
            let arg = self.parse_unary();
            self.depth -= 1;
            let arg = arg?;
            return Ok(Node::Unary {
                op,
                arg: Box::new(arg),
            });
        }
        self.parse_primary()
    }

    fn parse_primary(&mut self) -> PResult {
        let Some(tok) = self.peek().cloned() else {
            return Err("The formula ends too early.".to_string());
        };
        self.index += 1;
        match tok.kind.clone() {
            Kind::Num(n) => Ok(Node::Num(n)),
            Kind::Str(s) => Ok(Node::Str(s)),
            Kind::Bool(b) => Ok(Node::Bool(b)),
            Kind::Ref(id) => {
                if !self.refs.contains(&id) {
                    self.refs.push(id.clone());
                }
                Ok(Node::Ref(id))
            }
            Kind::Word(word) => self.parse_call(&word, tok.pos),
            Kind::Op("(") => {
                let inner = self.parse_or()?;
                if !self.is_op(&[")"]) {
                    return Err(format!("Check the brackets {}.", at(tok.pos)));
                }
                self.index += 1;
                Ok(inner)
            }
            Kind::Op(")") => Err(format!("Check the brackets {}.", at(tok.pos))),
            Kind::Op(_) => Err(format!("Check the \"{}\" {}.", tok.text(), at(tok.pos))),
        }
    }

    /// Parses the arguments after a function name. `pos` is the name's position.
    fn parse_call(&mut self, word: &str, pos: usize) -> PResult {
        if !self.is_op(&["("]) {
            return Err(format!("Check the word \"{word}\" {}.", at(pos)));
        }
        let name = word.to_ascii_lowercase();
        let Some((func, min, max)) = lookup_function(&name) else {
            return Err(format!("Unknown function \"{word}\" {}.", at(pos)));
        };
        let open_pos = self.peek().map_or(pos, |t| t.pos);
        self.index += 1;
        let mut args = Vec::new();
        if self.is_op(&[")"]) {
            self.index += 1;
        } else {
            loop {
                args.push(self.parse_or()?);
                if self.is_op(&[","]) {
                    self.index += 1;
                    continue;
                }
                if self.is_op(&[")"]) {
                    self.index += 1;
                    break;
                }
                return Err(format!("Check the brackets {}.", at(open_pos)));
            }
        }
        if args.len() < min || args.len() > max {
            return Err(arity_message(&name, min, max, pos));
        }
        Ok(Node::Call { func, args })
    }
}

/// Tokenizes and parses a formula. Returns the AST and its references, or the first problem
/// as a plain sentence.
fn parse(src: &str) -> Parsed {
    let tokens = tokenize(src)?;
    if tokens.is_empty() {
        return Err("Write a formula first.".to_string());
    }
    if tokens.len() > MAX_TOKENS {
        return Err(TOO_COMPLEX.to_string());
    }
    let mut parser = Parser {
        tokens,
        index: 0,
        refs: Vec::new(),
        depth: 0,
    };
    let node = parser.parse_or()?;
    if let Some(rest) = parser.peek().cloned() {
        if rest.kind == Kind::Op(")") {
            return Err(format!("Check the brackets {}.", at(rest.pos)));
        }
        return Err(format!("Check the \"{}\" {}.", rest.text(), at(rest.pos)));
    }
    Ok((node, parser.refs))
}

/// Runtime value. `Null` covers unanswered questions and unknown references, as JS `undefined`
/// and `null` both do in this language. Objects from the JSON side also become `Null`.
#[derive(Debug, Clone)]
enum Val {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    List(Vec<Val>),
}

impl Val {
    fn from_json(v: &Value) -> Val {
        match v {
            Value::Null | Value::Object(_) => Val::Null,
            Value::Bool(b) => Val::Bool(*b),
            Value::Number(n) => Val::Num(n.as_f64().unwrap_or(0.0)),
            Value::String(s) => Val::Str(s.clone()),
            Value::Array(items) => Val::List(items.iter().map(Val::from_json).collect()),
        }
    }
}

/// True when `t` (already trimmed) reads as a number: optional sign, digits with an optional
/// decimal part (or a bare `.digits`), and an optional exponent. Mirrors `NUMERIC_TEXT`.
fn is_numeric_text(t: &str) -> bool {
    let b = t.as_bytes();
    let digits_from = |mut j: usize| {
        while j < b.len() && b[j].is_ascii_digit() {
            j += 1;
        }
        j
    };
    let mut i = 0;
    if i < b.len() && (b[i] == b'+' || b[i] == b'-') {
        i += 1;
    }
    let int_end = digits_from(i);
    if int_end > i {
        i = int_end;
        if i < b.len() && b[i] == b'.' {
            i = digits_from(i + 1);
        }
    } else if i < b.len() && b[i] == b'.' {
        let frac_end = digits_from(i + 1);
        if frac_end == i + 1 {
            return false;
        }
        i = frac_end;
    } else {
        return false;
    }
    if i < b.len() && (b[i] == b'e' || b[i] == b'E') {
        let mut j = i + 1;
        if j < b.len() && (b[j] == b'+' || b[j] == b'-') {
            j += 1;
        }
        let exp_end = digits_from(j);
        if exp_end == j {
            return false;
        }
        i = exp_end;
    }
    i == b.len()
}

/// Numeric context: unanswered, text that is not a number, and lists all count as 0.
fn to_number(v: &Val) -> f64 {
    match v {
        Val::Null | Val::List(_) => 0.0,
        Val::Bool(b) => {
            if *b {
                1.0
            } else {
                0.0
            }
        }
        Val::Num(n) => finite_or_zero(*n),
        Val::Str(s) => {
            let t = s.trim();
            if !is_numeric_text(t) {
                return 0.0;
            }
            match t.replace('E', "e").parse::<f64>() {
                Ok(n) => finite_or_zero(n),
                Err(_) => 0.0,
            }
        }
    }
}

/// String context: unanswered is blank, and lists join with ", ".
fn to_text(v: &Val) -> String {
    match v {
        Val::Null => String::new(),
        Val::Bool(b) => b.to_string(),
        Val::Num(n) => js_number_string(*n),
        Val::Str(s) => s.clone(),
        Val::List(items) => items.iter().map(to_text).collect::<Vec<_>>().join(", "),
    }
}

fn to_bool(v: &Val) -> bool {
    match v {
        Val::Null => false,
        Val::Bool(b) => *b,
        Val::Num(n) => *n != 0.0 && !n.is_nan(),
        Val::Str(s) => !s.is_empty(),
        Val::List(items) => !items.is_empty(),
    }
}

fn loose_equals(a: &Val, b: &Val) -> bool {
    if matches!(a, Val::Bool(_)) || matches!(b, Val::Bool(_)) {
        return to_bool(a) == to_bool(b);
    }
    if matches!(a, Val::Num(_)) || matches!(b, Val::Num(_)) {
        let other = if matches!(a, Val::Num(_)) { b } else { a };
        // Text that is not a number can never equal a number; blank text counts as 0.
        if let Val::Str(s) = other {
            let t = s.trim();
            if !t.is_empty() && !is_numeric_text(t) {
                return false;
            }
        }
        return to_number(a) == to_number(b);
    }
    to_text(a) == to_text(b)
}

/// Two strings compare by UTF-16 code units, as JS does. Anything else compares as numbers.
fn ordered(op: &str, a: &Val, b: &Val) -> bool {
    if let (Val::Str(x), Val::Str(y)) = (a, b) {
        let ord = x.encode_utf16().cmp(y.encode_utf16());
        return match op {
            "<" => ord.is_lt(),
            "<=" => ord.is_le(),
            ">" => ord.is_gt(),
            ">=" => ord.is_ge(),
            _ => false,
        };
    }
    let (x, y) = (to_number(a), to_number(b));
    match op {
        "<" => x < y,
        "<=" => x <= y,
        ">" => x > y,
        ">=" => x >= y,
        _ => false,
    }
}

/// Shifts a number by a power of ten using its shortest decimal form, so 1.005 shifted by 2 is
/// exactly 100.5. Returns NaN for anything that cannot be shifted; callers clean that up.
fn shift_decimal(n: f64, places: i64) -> f64 {
    if !n.is_finite() {
        return f64::NAN;
    }
    let formatted = format!("{n:e}");
    let Some((mantissa, exponent)) = formatted.split_once('e') else {
        return f64::NAN;
    };
    let Ok(exp) = exponent.parse::<i64>() else {
        return f64::NAN;
    };
    format!("{mantissa}e{}", exp.saturating_add(places))
        .parse::<f64>()
        .unwrap_or(f64::NAN)
}

/// Rounds half away from zero.
fn round_half_away(x: f64, digits: i64) -> f64 {
    let sign = if x < 0.0 { -1.0 } else { 1.0 };
    let rounded = shift_decimal(x.abs(), digits).round();
    finite_or_zero(sign * shift_decimal(rounded, -digits))
}

/// Numbers inside lists count one by one; anything else counts as one number.
fn flatten_numbers(args: &[Val]) -> Vec<f64> {
    let mut out = Vec::new();
    for arg in args {
        match arg {
            Val::List(items) => out.extend(items.iter().map(to_number)),
            other => out.push(to_number(other)),
        }
    }
    out
}

fn num_arg(args: &[Val], i: usize) -> f64 {
    args.get(i).map_or(0.0, to_number)
}

fn val_arg(args: &[Val], i: usize) -> Val {
    args.get(i).cloned().unwrap_or(Val::Null)
}

struct Ctx<'a> {
    answers: &'a Map<String, Value>,
    variables: &'a HashMap<String, Val>,
    today: &'a str,
}

fn call_function(func: Func, args: &[Val], ctx: &Ctx) -> Val {
    match func {
        Func::Sum => Val::Num(finite_or_zero(
            flatten_numbers(args).iter().fold(0.0, |total, n| total + n),
        )),
        Func::Min => Val::Num(
            flatten_numbers(args)
                .into_iter()
                .reduce(f64::min)
                .map_or(0.0, finite_or_zero),
        ),
        Func::Max => Val::Num(
            flatten_numbers(args)
                .into_iter()
                .reduce(f64::max)
                .map_or(0.0, finite_or_zero),
        ),
        Func::Round => {
            let digits = args.get(1).map_or(0.0, |v| to_number(v).trunc());
            Val::Num(round_half_away(num_arg(args, 0), digits as i64))
        }
        Func::Floor => Val::Num(finite_or_zero(num_arg(args, 0).floor())),
        Func::Ceil => Val::Num(finite_or_zero(num_arg(args, 0).ceil())),
        Func::Abs => Val::Num(finite_or_zero(num_arg(args, 0).abs())),
        Func::If => {
            if args.first().is_some_and(to_bool) {
                val_arg(args, 1)
            } else {
                val_arg(args, 2)
            }
        }
        Func::Concat => Val::Str(args.iter().map(to_text).collect()),
        Func::Len => match val_arg(args, 0) {
            Val::List(items) => Val::Num(items.len() as f64),
            other => Val::Num(to_text(&other).encode_utf16().count() as f64),
        },
        Func::Number => Val::Num(num_arg(args, 0)),
        Func::Text => Val::Str(to_text(&val_arg(args, 0))),
        Func::Today => Val::Str(ctx.today.to_string()),
    }
}

fn eval(node: &Node, ctx: &Ctx) -> Val {
    match node {
        Node::Num(n) => Val::Num(*n),
        Node::Str(s) => Val::Str(s.clone()),
        Node::Bool(b) => Val::Bool(*b),
        Node::Ref(id) => {
            if id.starts_with("q_") {
                ctx.answers.get(id).map_or(Val::Null, Val::from_json)
            } else {
                ctx.variables.get(id).cloned().unwrap_or(Val::Null)
            }
        }
        Node::Unary { op, arg } => {
            let value = eval(arg, ctx);
            if *op == "!" {
                Val::Bool(!to_bool(&value))
            } else {
                Val::Num(finite_or_zero(-to_number(&value)))
            }
        }
        Node::Binary { op, left, right } => eval_binary(op, left, right, ctx),
        Node::Call { func, args } => {
            let values: Vec<Val> = args.iter().map(|arg| eval(arg, ctx)).collect();
            call_function(*func, &values, ctx)
        }
    }
}

fn eval_binary(op: &str, left: &Node, right: &Node, ctx: &Ctx) -> Val {
    // `&&` and `||` short-circuit, so the right side only runs when it can change the answer.
    if op == "&&" {
        return Val::Bool(to_bool(&eval(left, ctx)) && to_bool(&eval(right, ctx)));
    }
    if op == "||" {
        return Val::Bool(to_bool(&eval(left, ctx)) || to_bool(&eval(right, ctx)));
    }
    let a = eval(left, ctx);
    let b = eval(right, ctx);
    match op {
        "+" => Val::Num(finite_or_zero(to_number(&a) + to_number(&b))),
        "-" => Val::Num(finite_or_zero(to_number(&a) - to_number(&b))),
        "*" => Val::Num(finite_or_zero(to_number(&a) * to_number(&b))),
        "/" => {
            let divisor = to_number(&b);
            if divisor == 0.0 {
                Val::Num(0.0)
            } else {
                Val::Num(finite_or_zero(to_number(&a) / divisor))
            }
        }
        "%" => {
            let divisor = to_number(&b);
            if divisor == 0.0 {
                Val::Num(0.0)
            } else {
                Val::Num(finite_or_zero(to_number(&a) % divisor))
            }
        }
        "==" => Val::Bool(loose_equals(&a, &b)),
        "!=" => Val::Bool(!loose_equals(&a, &b)),
        _ => Val::Bool(ordered(op, &a, &b)),
    }
}

/// What a finished formula hands back: a number, text or a boolean. A list becomes its joined
/// text, and anything unusable becomes 0.
fn finish(v: Val) -> Val {
    match v {
        Val::Num(n) => Val::Num(finite_or_zero(n)),
        Val::Null => Val::Num(0.0),
        Val::List(items) => Val::Str(to_text(&Val::List(items))),
        other => other,
    }
}

/// Converts a finished value to JSON. Whole numbers stay integers, as JSON.stringify prints them.
fn to_json(v: &Val) -> Value {
    match v {
        Val::Null => Value::from(0),
        Val::Bool(b) => Value::Bool(*b),
        Val::Num(n) => {
            let n = finite_or_zero(*n);
            if n.fract() == 0.0 && n.abs() < 9.0e15 {
                Value::from(n as i64)
            } else {
                Value::from(n)
            }
        }
        Val::Str(s) => Value::String(s.clone()),
        Val::List(_) => Value::String(to_text(v)),
    }
}

/// Formats a number the way JS `String(n)` does: shortest round-trip digits, with exponent
/// notation outside 1e-7 (exclusive) to 1e21 (exclusive).
fn js_number_string(n: f64) -> String {
    if n.is_nan() {
        return "NaN".to_string();
    }
    if n.is_infinite() {
        return (if n > 0.0 { "Infinity" } else { "-Infinity" }).to_string();
    }
    if n == 0.0 {
        return "0".to_string();
    }
    let sign = if n < 0.0 { "-" } else { "" };
    let formatted = format!("{:e}", n.abs());
    let Some((mantissa, exponent)) = formatted.split_once('e') else {
        return format!("{n}");
    };
    let Ok(exp) = exponent.parse::<i64>() else {
        return format!("{n}");
    };
    let digits: String = mantissa.chars().filter(|c| c.is_ascii_digit()).collect();
    let k = digits.len() as i64;
    // The decimal point sits after this many digits (JS calls this n).
    let point = exp + 1;
    let body = if (k..=21).contains(&point) {
        format!("{digits}{}", "0".repeat((point - k) as usize))
    } else if (1..=21).contains(&point) {
        let (head, tail) = digits.split_at(point as usize);
        format!("{head}.{tail}")
    } else if (-5..=0).contains(&point) {
        format!("0.{}{digits}", "0".repeat((-point) as usize))
    } else {
        let e = point - 1;
        let exp_sign = if e < 0 { "-" } else { "+" };
        let head = if k == 1 {
            digits.clone()
        } else {
            format!("{}.{}", &digits[..1], &digits[1..])
        };
        format!("{head}e{exp_sign}{}", e.abs())
    };
    format!("{sign}{body}")
}

/// Parses and runs one formula against the answers and variable values.
/// A parse problem comes back as the plain sentence the editor shows. Evaluation never fails.
pub(super) fn evaluate_expression(
    src: &str,
    answers: &Map<String, Value>,
    vars: &HashMap<String, Value>,
    today: &str,
) -> Result<Value, String> {
    let (node, _refs) = parse(src)?;
    let variables: HashMap<String, Val> = vars
        .iter()
        .map(|(id, value)| (id.clone(), Val::from_json(value)))
        .collect();
    let ctx = Ctx {
        answers,
        variables: &variables,
        today,
    };
    Ok(to_json(&finish(eval(&node, &ctx))))
}

/// Everything `visit` needs, so the recursion passes one reference.
struct Plan<'a> {
    parsed: &'a HashMap<String, Parsed>,
    deps: &'a HashMap<String, Vec<String>>,
    answers: &'a Map<String, Value>,
    today: &'a str,
}

/// Whether `target` can be reached again by following dependencies from `from`.
fn reaches(graph: &HashMap<String, Vec<String>>, from: &str, target: &str) -> bool {
    let mut seen: HashSet<&str> = HashSet::new();
    let mut stack: Vec<&str> = graph
        .get(from)
        .map(|deps| deps.iter().map(String::as_str).collect())
        .unwrap_or_default();
    while let Some(id) = stack.pop() {
        if id == target {
            return true;
        }
        if !seen.insert(id) {
            continue;
        }
        if let Some(next) = graph.get(id) {
            stack.extend(next.iter().map(String::as_str));
        }
    }
    false
}

/// Evaluates dependencies first and stores each result in `result`. A variable that is already
/// stored (or is being visited, which only a cycle can cause) is skipped.
fn visit(id: &str, plan: &Plan, result: &mut HashMap<String, Val>, visiting: &mut HashSet<String>) {
    if result.contains_key(id) || visiting.contains(id) {
        return;
    }
    visiting.insert(id.to_string());
    if let Some(deps) = plan.deps.get(id) {
        for dep in deps {
            visit(dep, plan, result, visiting);
        }
    }
    let value = match plan.parsed.get(id) {
        Some(Ok((node, _))) => {
            let ctx = Ctx {
                answers: plan.answers,
                variables: &*result,
                today: plan.today,
            };
            finish(eval(node, &ctx))
        }
        _ => Val::Num(0.0),
    };
    result.insert(id.to_string(), value);
    visiting.remove(id);
}

/// Evaluates every variable in dependency order. Members of a cycle come back as 0, and so does
/// anything that cannot be parsed. Entries without a string `id` are skipped; a missing
/// `expression` counts as an empty formula, which is a parse error and so becomes 0.
/// A repeated id keeps its last expression, as the JS Map does.
pub(super) fn evaluate_variables(
    variables: &[Value],
    answers: &Map<String, Value>,
    today: &str,
) -> HashMap<String, Value> {
    let mut order: Vec<String> = Vec::new();
    let mut expressions: HashMap<String, String> = HashMap::new();
    for variable in variables {
        let Some(id) = variable.get("id").and_then(Value::as_str) else {
            continue;
        };
        if !expressions.contains_key(id) {
            order.push(id.to_string());
        }
        let expression = variable
            .get("expression")
            .and_then(Value::as_str)
            .unwrap_or("");
        expressions.insert(id.to_string(), expression.to_string());
    }

    let parsed: HashMap<String, Parsed> = expressions
        .iter()
        .map(|(id, expression)| (id.clone(), parse(expression)))
        .collect();
    let deps: HashMap<String, Vec<String>> = parsed
        .iter()
        .map(|(id, outcome)| {
            let list = match outcome {
                Ok((_, refs)) => refs
                    .iter()
                    .filter(|r| r.starts_with("v_") && expressions.contains_key(r.as_str()))
                    .cloned()
                    .collect(),
                Err(_) => Vec::new(),
            };
            (id.clone(), list)
        })
        .collect();

    let mut result: HashMap<String, Val> = order
        .iter()
        .filter(|id| reaches(&deps, id.as_str(), id.as_str()))
        .map(|id| (id.clone(), Val::Num(0.0)))
        .collect();
    let plan = Plan {
        parsed: &parsed,
        deps: &deps,
        answers,
        today,
    };
    let mut visiting: HashSet<String> = HashSet::new();
    for id in &order {
        visit(id, &plan, &mut result, &mut visiting);
    }
    result
        .iter()
        .map(|(id, value)| (id.clone(), to_json(value)))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const VECTORS: &str = include_str!("../../../../../web/src/lib/formFormula.vectors.json");

    fn vars_from(value: &Value) -> HashMap<String, Value> {
        value
            .as_object()
            .map(|map| map.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
            .unwrap_or_default()
    }

    #[test]
    fn every_shared_vector_matches_the_js_reference() {
        let cases: Vec<Value> = serde_json::from_str(VECTORS).expect("vectors file parses");
        assert!(!cases.is_empty(), "vectors file has cases");
        for (i, case) in cases.iter().enumerate() {
            let expr = case["expr"].as_str().expect("expr is a string");
            let answers = case["answers"].as_object().cloned().unwrap_or_default();
            let vars = vars_from(&case["variables"]);
            let today = case["today"].as_str().unwrap_or("");
            let outcome = evaluate_expression(expr, &answers, &vars, today);
            let expect = &case["expect"];
            if expect.get("error").and_then(Value::as_bool) == Some(true) {
                assert!(
                    outcome.is_err(),
                    "case {i} {expr:?} should fail, got {outcome:?}"
                );
                continue;
            }
            let value = outcome.unwrap_or_else(|e| panic!("case {i} {expr:?} failed: {e}"));
            match expect {
                Value::Number(_) => {
                    let want = expect.as_f64().expect("expected number");
                    let have = value
                        .as_f64()
                        .unwrap_or_else(|| panic!("case {i} {expr:?} gave {value:?}"));
                    assert!(
                        (have - want).abs() <= 1e-9,
                        "case {i} {expr:?}: want {want}, got {have}"
                    );
                }
                other => assert_eq!(value, *other, "case {i} {expr:?}"),
            }
        }
    }

    #[test]
    fn parse_errors_use_the_js_sentences() {
        let none = Map::new();
        let vars = HashMap::new();
        let err = |src: &str| evaluate_expression(src, &none, &vars, "").unwrap_err();
        assert_eq!(err(""), "Write a formula first.");
        assert_eq!(err("1 +"), "The formula ends too early.");
        assert_eq!(err("1 = 2"), "Check the symbol \"=\" near position 3.");
        assert_eq!(err("foo(1)"), "Unknown function \"foo\" near position 1.");
    }

    #[test]
    fn deep_or_long_formulas_are_refused_not_run() {
        let none = Map::new();
        let vars = HashMap::new();
        let err = |src: &str| evaluate_expression(src, &none, &vars, "").unwrap_err();
        assert_eq!(err(&format!("{}1", "!".repeat(100_000))), TOO_COMPLEX);
        assert_eq!(
            err(&format!("{}1{}", "(".repeat(100_000), ")".repeat(100_000))),
            TOO_COMPLEX
        );
        let nested_calls = format!("{}1{}", "abs(".repeat(5_000), ")".repeat(5_000));
        assert_eq!(err(&nested_calls), TOO_COMPLEX);
        assert_eq!(err(&vec!["1"; 3_000].join("+")), TOO_COMPLEX);
        // Short enough to tokenize, still too deep to parse.
        assert_eq!(err(&format!("{}1", "!".repeat(200))), TOO_COMPLEX);
        assert_eq!(
            err(&format!("{}1{}", "(".repeat(200), ")".repeat(200))),
            TOO_COMPLEX
        );
        // An ordinary nested formula still runs.
        let ok = format!("{}1{}", "(".repeat(20), ")".repeat(20));
        assert_eq!(
            evaluate_expression(&ok, &none, &vars, "").unwrap().as_f64(),
            Some(1.0)
        );
    }

    #[test]
    fn variables_run_in_dependency_order_and_cycles_are_zero() {
        let variables = [
            json!({"id": "v_a", "expression": "{v_b} + 1"}),
            json!({"id": "v_b", "expression": "2"}),
            json!({"id": "v_c", "expression": "{v_c} + 1"}),
            json!({"id": "v_d", "expression": "{v_a} * 10"}),
            json!({"id": "v_e", "expression": "{v_c} + 5"}),
            json!({"id": "v_f", "expression": "1 +"}),
        ];
        let out = evaluate_variables(&variables, &Map::new(), "2026-11-29");
        let num = |id: &str| out.get(id).and_then(Value::as_f64);
        assert_eq!(num("v_a"), Some(3.0));
        assert_eq!(num("v_b"), Some(2.0));
        assert_eq!(num("v_c"), Some(0.0));
        assert_eq!(num("v_d"), Some(30.0));
        assert_eq!(num("v_e"), Some(5.0));
        assert_eq!(num("v_f"), Some(0.0));
    }

    #[test]
    fn text_uses_js_number_formatting() {
        let none = Map::new();
        let vars = HashMap::new();
        let text = |src: &str| {
            evaluate_expression(src, &none, &vars, "")
                .unwrap()
                .as_str()
                .unwrap()
                .to_string()
        };
        assert_eq!(text("text(0.0000001)"), "1e-7");
        assert_eq!(text("text(0.000001)"), "0.000001");
        assert_eq!(text("text(1000000000000000000000)"), "1e+21");
        assert_eq!(text("text(0.1 + 0.2)"), "0.30000000000000004");
    }
}
