// E.164 helpers with no other imports. config.mjs loads these before the
// results store is created, so a .env path is applied first.
const E164 = /^\+[1-9]\d{6,14}$/;
// Characters someone uses when writing a number. Anything else, including
// letters, rejects the value instead of being deleted.
const PHONE_SEPARATOR = /[\s().-]/g;

// 30 days. CALLWRIGHT_SMS_REPLY_WINDOW_HOURS overrides this.
export const SMS_REPLY_WINDOW_HOURS_DEFAULT = 720;

// True only for a canonical E.164 string, with no spaces or punctuation.
export function isCanonicalE164(raw) {
  return E164.test(String(raw ?? "").trim());
}

export function normalizeE164(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed.startsWith("+")) return null;
  const rest = trimmed.slice(1);
  if (/[^\d\s().-]/.test(rest)) return null;
  const n = `+${rest.replace(PHONE_SEPARATOR, "")}`;
  return E164.test(n) ? n : null;
}

// Entries in a comma-separated list that are not phone numbers. Duplicates of
// a valid number are not errors; the list is deduped when it is parsed.
export function invalidE164Entries(value) {
  return String(value ?? "").split(",").map((part) => part.trim()).filter(Boolean).filter((part) => !normalizeE164(part));
}

export function parseSmsAllowlist(value) {
  const out = [];
  for (const part of String(value ?? "").split(",")) {
    const n = normalizeE164(part);
    if (n && !out.includes(n)) out.push(n);
  }
  return out;
}

// allowlist (default) texts only the allowlist and the reply window.
// confirm also texts numbers in CALLWRIGHT_SMS_COUNTRIES after a dry run.
export function parseSmsPolicy(value) {
  return String(value ?? "").trim().toLowerCase() === "confirm" ? "confirm" : "allowlist";
}

// A calling-code prefix is "+" plus at least one digit. A bare "+" would match
// every E.164 number, so it is dropped instead.
const SMS_COUNTRY_PREFIX = /^\+\d+$/;

export function smsCountryPrefix(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return null;
  const c = trimmed.startsWith("+") ? trimmed : `+${trimmed}`;
  return SMS_COUNTRY_PREFIX.test(c) ? c : null;
}

// Blank means +1. Anything else keeps only real prefixes, and may be empty.
export function parseSmsCountries(value) {
  if (value == null || String(value).trim() === "") return ["+1"];
  const out = [];
  for (const part of String(value).split(",")) {
    const c = smsCountryPrefix(part);
    if (c && !out.includes(c)) out.push(c);
  }
  return out;
}

// Numbers this server answers and can use as outbound caller IDs.
export function servedPhoneNumbers(env = process.env) {
  const primary = normalizeE164(env.TWILIO_PHONE_NUMBER);
  const numbers = [];
  for (const n of [primary, ...parseSmsAllowlist(env.TWILIO_PHONE_NUMBERS), ...parseSmsAllowlist(env.TWILIO_EXTRA_NUMBERS)]) {
    if (n && !numbers.includes(n)) numbers.push(n);
  }
  return { primary, numbers };
}

// Agent Connect reads TWILIO_PHONE_NUMBERS as the voice/SMS allowlist and
// keeps TWILIO_PHONE_NUMBER as the default sender. Call this before
// TACConfig.fromEnv() when a second number should be answered the same way.
export function applyServedNumbers(env = process.env) {
  const served = servedPhoneNumbers(env);
  const extras = parseSmsAllowlist(env.TWILIO_EXTRA_NUMBERS);
  if (extras.length) env.TWILIO_PHONE_NUMBERS = served.numbers.join(",");
  return served;
}
