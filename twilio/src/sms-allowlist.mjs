// E.164 helpers with no other imports. config.mjs loads these before the
// results store is created, so a .env path is applied first.
const E164 = /^\+[1-9]\d{6,14}$/;

// 30 days. CALLWRIGHT_SMS_REPLY_WINDOW_HOURS overrides this.
export const SMS_REPLY_WINDOW_HOURS_DEFAULT = 720;

export function normalizeE164(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed.startsWith("+")) return null;
  const n = `+${trimmed.slice(1).replace(/\D/g, "")}`;
  return E164.test(n) ? n : null;
}

export function parseSmsAllowlist(value) {
  const out = [];
  for (const part of String(value ?? "").split(",")) {
    const n = normalizeE164(part);
    if (n && !out.includes(n)) out.push(n);
  }
  return out;
}

// Numbers this server answers. The primary stays the default outbound caller
// ID. TWILIO_EXTRA_NUMBERS (toll-free, and any others) are added to Agent
// Connect's inbound allowlist without taking over outbound calls.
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
