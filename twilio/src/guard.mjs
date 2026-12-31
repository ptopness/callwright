import { normalizeE164, servedPhoneNumbers } from "./sms-allowlist.mjs";

// Outbound dial policy. Every outbound call passes through checkDial().
//
//   CALLWRIGHT_DIAL_POLICY=allowlist (default)  only numbers in CALLWRIGHT_ALLOWED_NUMBERS.
//   CALLWRIGHT_DIAL_POLICY=confirm              any number in CALLWRIGHT_DIAL_COUNTRIES, once the user has
//                                          confirmed it via place_call (dry run, then confirm:true).
//
// Backstops in both modes: never our own number, no US premium-rate (900/976) or
// Italian, French, Spanish and German special-rate numbers, at most CALLWRIGHT_MAX_CALLS_PER_HOUR calls, and a cooldown before
// redialing the same number. CALLWRIGHT_DIAL_COUNTRIES_EXTRA adds to the country list. Numbers in
// CALLWRIGHT_ALLOWED_NUMBERS (e.g. your own test phone) skip the country check and cooldown.
// Twilio's Voice Geo Permissions still apply on top of this.
const E164 = /^\+[1-9]\d{6,14}$/;

// Countries where only ordinary numbers can be dialed. Everything else there is premium,
// shared-cost or personal numbering.
const ORDINARY_NUMBERS = {
  // Landlines 0, mobiles 3, VoIP 5, freephone 80. Not 89x, 199, 178, 166 or 84x.
  "+39": { country: "Italian", ok: /^(0|3|5|80)/, hint: "If it's a landline, keep the 0 after +39 (e.g. +39 06...)." },
  // Landlines 1-5, mobiles 6 and 7, VoIP 9, freephone and ordinary-rate 80. Not 81, 82 or 89.
  "+33": { country: "French", ok: /^([1-7]|9|80)/, hint: "Leave out the 0 after +33 (e.g. +33 1...)." },
  // Mobiles 6 and 71-79, landlines 8 and 9, VoIP 51, freephone 800 and 900. Not 70x, 80x or 90x.
  "+34": { country: "Spanish", ok: /^(6|7[1-9]|51|8[1-9]|9[1-9]|[89]00)/, hint: "" },
  // Landlines 2-9, mobiles 15-17, VoIP 32, freephone 800. Not 900, 700, 137, 180 or paging (164, 168, 169).
  "+49": { country: "German", ok: /^(1(?!6[489])[5-7]|(?!700|900)[2-9])/, hint: "Leave out the 0 after +49 (e.g. +49 30...)." },
};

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
  const special = Object.entries(ORDINARY_NUMBERS).find(([code, { ok }]) => to.startsWith(code) && !ok.test(to.slice(code.length)));
  if (special) return deny(`That ${special[1].country} number isn't a landline, mobile or freephone number. Special-rate numbers are blocked. ${special[1].hint}`.trim());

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
