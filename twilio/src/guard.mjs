import { normalizeE164, servedPhoneNumbers } from "./sms-allowlist.mjs";

// Outbound dial policy. Every outbound call passes through checkDial().
//
//   CALLWRIGHT_DIAL_POLICY=allowlist (default)  only numbers in CALLWRIGHT_ALLOWED_NUMBERS.
//   CALLWRIGHT_DIAL_POLICY=confirm              any number in CALLWRIGHT_DIAL_COUNTRIES, once the user has
//                                          confirmed it via place_call (dry run, then confirm:true).
//
// Backstops in both modes: never our own number, no US premium-rate (900/976) or
// Italian special-rate numbers, at most CALLWRIGHT_MAX_CALLS_PER_HOUR calls, and a cooldown before
// redialing the same number. CALLWRIGHT_DIAL_COUNTRIES_EXTRA adds to the country list. Numbers in
// CALLWRIGHT_ALLOWED_NUMBERS (e.g. your own test phone) skip the country check and cooldown.
// Twilio's Voice Geo Permissions still apply on top of this.
const E164 = /^\+[1-9]\d{6,14}$/;

const list = (s) => String(s || "").split(",").map((x) => x.trim()).filter(Boolean);

// Every served number and the SMS sender are blocked even in confirm mode.
function ownNumbers(env) {
  return [
    ...servedPhoneNumbers(env).numbers,
    normalizeE164(env.TWILIO_SMS_FROM),
    env.TWILIO_PHONE_NUMBER?.trim(),
    env.TWILIO_SMS_FROM?.trim(),
  ];
}

export function allowedNumbers(env = process.env) {
  return list(env.CALLWRIGHT_ALLOWED_NUMBERS);
}

export function dialPolicy(env = process.env) {
  const mode = String(env.CALLWRIGHT_DIAL_POLICY || "allowlist").toLowerCase() === "confirm" ? "confirm" : "allowlist";
  return {
    mode,
    allowed: allowedNumbers(env),
    countries: [...new Set([...list(env.CALLWRIGHT_DIAL_COUNTRIES || "+1"), ...list(env.CALLWRIGHT_DIAL_COUNTRIES_EXTRA)]
      .map((c) => (c.startsWith("+") ? c : `+${c}`)).filter((c) => /^\+[1-9]\d*$/.test(c)))],   // a bare "+" would match every number
    maxPerHour: Number(env.CALLWRIGHT_MAX_CALLS_PER_HOUR || 10),
    cooldownMin: Number(env.CALLWRIGHT_SAME_NUMBER_COOLDOWN_MIN || 10),
  };
}

// history: outbound calls already placed, [{ to, startedAt }] (newest first or any order).
export function checkDial(to, { env = process.env, history = [], now = Date.now() } = {}) {
  const p = dialPolicy(env);
  const deny = (reason) => ({ ok: false, reason, policy: p.mode });
  if (!E164.test(String(to || ""))) return deny(`"${to}" is not an E.164 number (e.g. +15551234567).`);
  if (ownNumbers(env).includes(to)) return deny("That's this server's own number.");
  if (/^\+1(900|976)\d{7}$/.test(to)) return deny("US premium-rate numbers (900/976) are blocked.");
  // Italian landlines start with 0, mobiles with 3, VoIP with 5, freephone with 80. The rest
  // (89x, 199, 178, 166, 84x) are premium or shared-cost.
  if (/^\+39(?!0|3|5|80)/.test(to)) return deny("That Italian number isn't a landline, mobile or freephone number. Special-rate numbers are blocked. If it's a landline, keep the 0 after +39 (e.g. +39 06...).");

  const isAllowlisted = p.allowed.includes(to);
  if (p.mode === "allowlist") {
    if (!p.allowed.length) return deny("CALLWRIGHT_ALLOWED_NUMBERS is empty, so outbound calls are disabled (or set CALLWRIGHT_DIAL_POLICY=confirm).");
    if (!isAllowlisted) return deny(`${to} isn't in CALLWRIGHT_ALLOWED_NUMBERS (dial policy: allowlist).`);
  } else if (!isAllowlisted && !p.countries.some((c) => to.startsWith(c))) {
    return deny(`${to} is outside the allowed countries (${p.countries.join(", ")}). Add its code to CALLWRIGHT_DIAL_COUNTRIES.`);
  }

  const ts = (h) => Date.parse(h.startedAt || h.endedAt || 0);
  const lastHour = history.filter((h) => now - ts(h) < 3600000).length;
  if (lastHour >= p.maxPerHour) return deny(`Hourly cap reached (${p.maxPerHour} calls in the last hour; CALLWRIGHT_MAX_CALLS_PER_HOUR).`);
  if (!isAllowlisted) {
    const recentSame = history.find((h) => h.to === to && now - ts(h) < p.cooldownMin * 60000);
    if (recentSame) return deny(`${to} was called less than ${p.cooldownMin} min ago (CALLWRIGHT_SAME_NUMBER_COOLDOWN_MIN). Avoid repeat calls.`);
  }
  return { ok: true, policy: p.mode, needsConfirm: true };
}

export function assertDialAllowed(to, opts) {
  const r = checkDial(to, opts);
  if (!r.ok) throw new Error(`Refusing to dial: ${r.reason}`);
  return true;
}
