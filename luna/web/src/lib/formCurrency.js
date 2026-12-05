/**
 * Money for payment questions. Amounts are whole numbers of the currency's
 * smallest unit (cents, pence, yen), never floats, because that is what
 * Stripe takes and 19.99 is not exact as a float.
 *
 * The exponent table below is mirrored in lunad
 * (`crates/lunad/src/api/forms/shape.rs`, `currency_exponent`); both sides
 * carry a test with the same list, so change them together.
 */

/** Digits after the decimal point, by lowercase ISO code. JPY has none. */
export const CURRENCY_EXPONENTS = Object.freeze({
  usd: 2,
  eur: 2,
  gbp: 2,
  cad: 2,
  aud: 2,
  chf: 2,
  jpy: 0,
});

/** Stripe takes at most eight digits in the smallest unit. */
export const MAX_AMOUNT_MINOR = 99_999_999;

/**
 * Smallest charge Stripe accepts, in the currency's smallest unit. Mirrored in
 * lunad (`min_amount_minor` in shape.rs); change them together.
 */
export const MIN_AMOUNT_MINOR = Object.freeze({
  usd: 50,
  eur: 50,
  gbp: 30,
  cad: 50,
  aud: 50,
  chf: 50,
  jpy: 50,
});

/**
 * @param {unknown} code
 * @returns {number | null} the smallest chargeable amount, or null for a currency Luna does not know
 */
export function minAmountMinor(code) {
  const key = typeof code === "string" ? code.toLowerCase() : "";
  return Object.hasOwn(MIN_AMOUNT_MINOR, key) ? MIN_AMOUNT_MINOR[/** @type {keyof typeof MIN_AMOUNT_MINOR} */ (key)] : null;
}

/**
 * @param {unknown} code
 * @returns {number | null} digits after the point, or null for a currency
 *   Luna does not know
 */
export function currencyExponent(code) {
  const key = typeof code === "string" ? code.toLowerCase() : "";
  return Object.hasOwn(CURRENCY_EXPONENTS, key) ? CURRENCY_EXPONENTS[/** @type {keyof typeof CURRENCY_EXPONENTS} */ (key)] : null;
}

/**
 * Whether `minor` is an amount a payment can take: a whole number above zero
 * and within Stripe's limit.
 * @param {unknown} minor
 */
export function isValidAmountMinor(minor) {
  return Number.isSafeInteger(minor) && /** @type {number} */ (minor) > 0 && /** @type {number} */ (minor) <= MAX_AMOUNT_MINOR;
}

/**
 * Turn what a person typed ("12.5", "1,250.00", "500") into whole smallest
 * units without going through a float. Too many decimals for the currency, a
 * negative sign or any stray character is an error. An empty string is
 * `{ ok: true, minor: null }`, meaning no amount set yet.
 *
 * @param {string} text
 * @param {unknown} code
 * @returns {{ ok: true, minor: number | null } | { ok: false, error: string }}
 */
export function majorTextToMinor(text, code) {
  const exponent = currencyExponent(code);
  if (exponent === null) return { ok: false, error: "Pick a currency first." };
  const raw = String(text ?? "").trim().replace(/,/g, "");
  if (!raw) return { ok: true, minor: null };
  const match = /^(\d+)(?:\.(\d*))?$/.exec(raw);
  if (!match) return { ok: false, error: "Enter an amount like 12.50." };
  const whole = match[1];
  const typedFraction = match[2] ?? "";
  // Trailing zeros past the currency's digits are harmless ("12.00" yen).
  const fraction = typedFraction.slice(0, exponent);
  if (/[^0]/.test(typedFraction.slice(exponent))) {
    return {
      ok: false,
      error: exponent === 0 ? "This currency has no cents. Enter a whole number." : `Use at most ${exponent} decimal places.`,
    };
  }
  const digits = `${whole}${fraction.padEnd(exponent, "0")}`.replace(/^0+(?=\d)/, "");
  if (digits.length > String(MAX_AMOUNT_MINOR).length) {
    return { ok: false, error: "That amount is too large for a payment." };
  }
  const minor = Number(digits);
  if (!isValidAmountMinor(minor)) return { ok: false, error: "Enter an amount above zero." };
  return { ok: true, minor };
}

/**
 * The text for an amount in smallest units: 1999 USD -> "19.99", 500 JPY ->
 * "500". Not valid money gives "".
 * @param {unknown} minor
 * @param {unknown} code
 */
export function minorToMajorText(minor, code) {
  const exponent = currencyExponent(code);
  if (exponent === null || !isValidAmountMinor(minor)) return "";
  const digits = String(minor).padStart(exponent + 1, "0");
  if (exponent === 0) return digits;
  return `${digits.slice(0, -exponent)}.${digits.slice(-exponent)}`;
}

/**
 * The same typed amount in another currency's units, or null when it cannot
 * be kept exactly (12.50 has no yen form).
 * @param {unknown} minor
 * @param {unknown} from
 * @param {unknown} to
 */
export function convertMinor(minor, from, to) {
  const result = majorTextToMinor(minorToMajorText(minor, from), to);
  return result.ok ? result.minor : null;
}
