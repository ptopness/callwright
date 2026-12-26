// Outbound SMS. Off unless CALLWRIGHT_ENABLE_OUTBOUND_SMS=1.
//
// When TWILIO_SMS_FROM is an E.164 number, texts are sent with From set to it
// (the toll-free path). Otherwise they go through the Messaging Service.
// Recipients must be on the allowlist (CALLWRIGHT_SMS_ALLOWLIST merged with
// the stored sms-allowlist.json) or inside the reply window, and must not
// have texted STOP. CALLWRIGHT_SMS_POLICY=confirm also lets send_sms text a
// number in CALLWRIGHT_SMS_COUNTRIES after a dry run and confirm:true.
// Links and phone numbers are rejected. Throughput is capped at 1 segment
// per second and 3,000 segments/UTC-day. Nothing here places a call.
//
// The program name is the registered campaign name. It is not a secret; the
// Messaging Service SID and Twilio credentials stay in the environment.
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import twilio from "twilio";
import { SMS_REPLY_WINDOW_HOURS_DEFAULT, isCanonicalE164, normalizeE164, parseSmsAllowlist, parseSmsPolicy, smsCountryPrefix } from "./sms-allowlist.mjs";
import { RESULTS_DIR, maskNumber, sameNumber } from "./store.mjs";

export { SMS_REPLY_WINDOW_HOURS_DEFAULT, isCanonicalE164, normalizeE164, parseSmsAllowlist, parseSmsPolicy };

// The registered campaign name. Every text starts with it, so there is no default.
export function smsProgramName(env = process.env) {
  return String(env.CALLWRIGHT_SMS_PROGRAM_NAME || "").trim();
}
export const SMS_STOP_LINE = "Reply STOP to opt out.";
export const SMS_SEGMENT_INTERVAL_MS = 1000;
export const SMS_DAILY_SEGMENT_CAP = 3000;
export const SMS_MAX_BODY_LENGTH = 1600;

const MG_SID = /^MG[0-9a-fA-F]{32}$/;

export class SmsConsentError extends Error {
  constructor(message) {
    super(message);
    this.name = "SmsConsentError";
    this.code = "consent_unreadable";
  }
}

export class SmsAllowlistError extends Error {
  constructor(message) {
    super(message);
    this.name = "SmsAllowlistError";
    this.code = "allowlist_unreadable";
  }
}

export const SMS_ALLOWLIST_LABEL_MAX = 80;
export const SMS_ALLOWLIST_NOTE_MAX = 500;

// Whole-message keywords only, matching carrier STOP/START handling.
const OPT_OUT_WORDS = new Set(["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT"]);
const OPT_IN_WORDS = new Set(["START", "UNSTOP"]);

// Any domain shape, not a fixed suffix list: example.de/hours and example.xyz count.
const URL_RE = /(?:https?:\/\/|www\.)\S+|\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b|\b(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/\S*)?/i;
// min is the digit count that makes a match a phone number. Dates such as
// 2026-12-06 stay under the grouped-number minimum.
const PHONE_RULES = [
  { re: /\+\d{1,3}(?:[\s./-]*\(?\d+\)?)+/g, min: 8 },
  { re: /\(\d{2,5}\)[\s./-]*\d{2,4}[\s./-]*\d{3,8}\b/g, min: 7 },
  { re: /\b\d{3}[\s./-]\d{3}[\s./-]\d{4}\b/g, min: 10 },
  { re: /\b\d{3}[\s./-]\d{4}\b/g, min: 7 },
  { re: /\(\d{3}\)[\s./-]*\d{3,4}\b/g, min: 7 },
  { re: /(?:\d[\s./-]){6,14}\d/g, min: 7 },
  { re: /\b\d{10,15}\b/g, min: 10 },
  { re: /(?:\b\d{2,4}[\s./-]){2,}\d{2,4}\b/g, min: 10 },
];

// GSM-7 basic set. Anything else is counted as UCS-2, which over-counts a
// little for extension characters and keeps the daily cap on the safe side.
const GSM7_CHARS = "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";
const GSM7 = new Set(GSM7_CHARS);

export function smsConsentPath(file) {
  return file || path.join(RESULTS_DIR, "sms-consent.json");
}

// Stored next to sms-consent.json, not inside it. Consent saves rewrite that
// file from a fixed set of keys, which would drop an allowlist kept there.
export function smsAllowlistPath({ file, consentFile } = {}) {
  if (file) return file;
  return path.join(path.dirname(smsConsentPath(consentFile)), "sms-allowlist.json");
}

function canonicalAllowlist(allowlist) {
  if (Array.isArray(allowlist)) {
    const out = [];
    for (const item of allowlist) {
      const n = normalizeE164(item);
      if (n && !out.includes(n)) out.push(n);
    }
    return out;
  }
  return parseSmsAllowlist(allowlist);
}

export function classifySmsKeyword(body) {
  const word = String(body ?? "").trim().replace(/[.!\s]+$/g, "").trim().toUpperCase();
  if (OPT_OUT_WORDS.has(word)) return { kind: "stop", word };
  if (OPT_IN_WORDS.has(word)) return { kind: "start", word };
  return null;
}

function emptyState() {
  return { optedOut: {}, daily: { date: "", segments: 0 }, seenSids: {}, latest: {}, lastInbound: {}, lastInboundTo: {} };
}

function loadState(file) {
  const p = smsConsentPath(file);
  let raw;
  try {
    raw = readFileSync(p, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return emptyState();
    throw new SmsConsentError("SMS consent state could not be read.");
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw new SmsConsentError("SMS consent state is not valid JSON."); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new SmsConsentError("SMS consent state is not valid JSON.");
  const optedOut = parsed.optedOut ?? {};
  const daily = parsed.daily ?? { date: "", segments: 0 };
  const seenSids = parsed.seenSids ?? {};
  const latest = parsed.latest ?? {};
  const lastInbound = parsed.lastInbound ?? {};
  const lastInboundTo = parsed.lastInboundTo ?? {};
  if (typeof optedOut !== "object" || Array.isArray(optedOut)) throw new SmsConsentError("SMS consent state is not valid JSON.");
  if (typeof daily !== "object" || Array.isArray(daily)) throw new SmsConsentError("SMS consent state is not valid JSON.");
  if (typeof seenSids !== "object" || Array.isArray(seenSids)) throw new SmsConsentError("SMS consent state is not valid JSON.");
  if (typeof latest !== "object" || Array.isArray(latest)) throw new SmsConsentError("SMS consent state is not valid JSON.");
  if (typeof lastInbound !== "object" || Array.isArray(lastInbound)) throw new SmsConsentError("SMS consent state is not valid JSON.");
  if (typeof lastInboundTo !== "object" || Array.isArray(lastInboundTo)) throw new SmsConsentError("SMS consent state is not valid JSON.");
  for (const [num, rec] of Object.entries(optedOut)) {
    if (!latest[num] && rec?.at) latest[num] = { at: rec.at, kind: "stop", keyword: rec.keyword };
  }
  return {
    optedOut,
    daily: { date: String(daily.date || ""), segments: Number(daily.segments) || 0 },
    seenSids,
    latest,
    lastInbound,
    lastInboundTo,
  };
}

function saveState(file, data) {
  const p = smsConsentPath(file);
  const dir = path.dirname(p);
  const tmp = path.join(dir, `.${path.basename(p)}.${process.pid}.tmp`);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(tmp, JSON.stringify(data, null, 2));
    renameSync(tmp, p);
  } catch {
    try { unlinkSync(tmp); } catch { /* the original file is untouched */ }
    throw new SmsConsentError("SMS consent state could not be written.");
  }
}

function emptyAllowlist() {
  return { entries: {} };
}

function loadAllowlist(file) {
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return emptyAllowlist();
    throw new SmsAllowlistError("SMS allowlist could not be read.");
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw new SmsAllowlistError("SMS allowlist is not valid JSON."); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new SmsAllowlistError("SMS allowlist is not valid JSON.");
  const entries = parsed.entries ?? {};
  if (typeof entries !== "object" || Array.isArray(entries)) throw new SmsAllowlistError("SMS allowlist is not valid JSON.");
  const clean = {};
  for (const [key, rec] of Object.entries(entries)) {
    const n = normalizeE164(key);
    // Keep only canonical keys. A hand-edited typo is skipped, not sent to.
    if (!n || n !== key) continue;
    if (!rec || typeof rec !== "object" || Array.isArray(rec)) continue;
    const entry = {};
    if (typeof rec.addedAt === "string" && rec.addedAt) entry.addedAt = rec.addedAt;
    if (typeof rec.label === "string" && rec.label.trim()) entry.label = rec.label.trim();
    if (typeof rec.note === "string" && rec.note.trim()) entry.note = rec.note.trim();
    clean[n] = entry;
  }
  return { entries: clean };
}

function saveAllowlist(file, data) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(tmp, JSON.stringify(data, null, 2));
    renameSync(tmp, file);
  } catch {
    try { unlinkSync(tmp); } catch { /* the original file is untouched */ }
    throw new SmsAllowlistError("SMS allowlist could not be written.");
  }
}

function dynamicNumbers(file) {
  return Object.keys(loadAllowlist(file).entries).sort();
}

// Static env numbers first, then stored numbers. One entry per E.164 value.
function mergedAllowlist(allowlist, file) {
  const out = canonicalAllowlist(allowlist);
  if (!file) return out;
  for (const n of dynamicNumbers(file)) {
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

function countryPrefixes(countries) {
  if (countries == null) return ["+1"];
  const parts = Array.isArray(countries) ? countries : String(countries).split(",");
  const out = [];
  for (const part of parts) {
    const c = smsCountryPrefix(part);
    if (c && !out.includes(c)) out.push(c);
  }
  return out;
}

// `file` and `allowlistFile` are the same path. Callers use either name.
function allowlistTarget({ file, allowlistFile, consentFile } = {}) {
  return smsAllowlistPath({ file: file || allowlistFile, consentFile });
}

// undefined keeps the stored value. A string replaces it. Too-long is an error.
function storedText(value, max) {
  if (value === undefined) return undefined;
  const text = String(value).replace(/\r\n/g, "\n").trim();
  if (text.length > max) return { tooLong: true };
  return text;
}

export function addSmsAllowlist(to, { file, allowlistFile, consentFile, label, note, now = new Date() } = {}) {
  const dest = normalizeE164(to);
  if (!dest) return { ok: false, reason: "invalid_e164" };
  const nextLabel = storedText(label, SMS_ALLOWLIST_LABEL_MAX);
  const nextNote = storedText(note, SMS_ALLOWLIST_NOTE_MAX);
  if (nextLabel?.tooLong) return { ok: false, reason: "label_too_long" };
  if (nextNote?.tooLong) return { ok: false, reason: "note_too_long" };
  const where = allowlistTarget({ file, allowlistFile, consentFile });
  const data = loadAllowlist(where);
  const prev = data.entries[dest];
  const labelText = nextLabel === undefined ? (prev?.label || "") : nextLabel;
  const noteText = nextNote === undefined ? (prev?.note || "") : nextNote;
  const entry = { addedAt: prev?.addedAt || now.toISOString() };
  if (labelText) entry.label = labelText;
  if (noteText) entry.note = noteText;
  data.entries[dest] = entry;
  saveAllowlist(where, data);
  return { ok: true, to: dest, label: labelText, note: noteText, added_at: entry.addedAt, updated: Boolean(prev) };
}

export function removeSmsAllowlist(to, { file, allowlistFile, consentFile, allowlist = [] } = {}) {
  const dest = normalizeE164(to);
  if (!dest) return { ok: false, reason: "invalid_e164" };
  const where = allowlistTarget({ file, allowlistFile, consentFile });
  const data = loadAllowlist(where);
  const had = Object.prototype.hasOwnProperty.call(data.entries, dest);
  if (had) {
    delete data.entries[dest];
    saveAllowlist(where, data);
  }
  const stillStatic = canonicalAllowlist(allowlist).includes(dest);
  if (!had) return { ok: true, removed: false, to: dest, reason: stillStatic ? "static_only" : "not_found", static: stillStatic };
  return { ok: true, removed: true, to: dest, static: stillStatic };
}

export function listSmsAllowlist({ file, allowlistFile, consentFile, allowlist = [] } = {}) {
  const data = loadAllowlist(allowlistTarget({ file, allowlistFile, consentFile }));
  const dynamic = Object.keys(data.entries).sort().map((to) => ({
    to,
    label: data.entries[to].label || "",
    note: data.entries[to].note || "",
    added_at: data.entries[to].addedAt || null,
  }));
  const staticNumbers = canonicalAllowlist(allowlist);
  const merged = [];
  for (const n of [...staticNumbers, ...dynamic.map((entry) => entry.to)]) {
    if (!merged.includes(n)) merged.push(n);
  }
  return { dynamic, static: staticNumbers, allowlist_count: merged.length };
}

const SEEN_SID_CAP = 500;

export function applySmsConsent(from, classified, { file, now = new Date(), messageSid = "" } = {}) {
  if (!classified || (classified.kind !== "stop" && classified.kind !== "start")) return null;
  const n = normalizeE164(from);
  if (!n) return null;
  const data = loadState(file);
  const sid = String(messageSid || "").trim();
  const at = now.toISOString();
  // A retried webhook must not undo a newer STOP or START for a different message.
  if (sid && Object.prototype.hasOwnProperty.call(data.seenSids, sid)) return classified.kind;
  const current = data.latest[n];
  if (sid) data.seenSids[sid] = at;
  // An older message, including a START Twilio retries after a later STOP, does not win.
  if (!current || current.at <= at) {
    if (classified.kind === "stop") data.optedOut[n] = { at, keyword: classified.word };
    else delete data.optedOut[n];
    data.latest[n] = { at, kind: classified.kind, keyword: classified.word };
  }
  if (sid) {
    const keys = Object.keys(data.seenSids);
    if (keys.length > SEEN_SID_CAP) {
      keys.sort((a, b) => String(data.seenSids[a]).localeCompare(String(data.seenSids[b])));
      for (const key of keys.slice(0, keys.length - SEEN_SID_CAP)) delete data.seenSids[key];
    }
  }
  saveState(file, data);
  return classified.kind;
}

// Last non-STOP inbound from this sender. A STOP does not open a reply window.
// The timestamp is the message's own receivedAt, so a webhook retry does not extend it.
export function recordInboundForReply(from, { file, now = new Date(), body = "", to = "" } = {}) {
  if (classifySmsKeyword(body)?.kind === "stop") return null;
  const n = normalizeE164(from);
  if (!n) return null;
  const data = loadState(file);
  const at = now.toISOString();
  const prev = data.lastInbound[n];
  if (!prev || prev <= at) {
    data.lastInbound[n] = at;
    // Which of our numbers they texted, so a reply can leave from that number.
    const inboundTo = normalizeE164(to);
    if (inboundTo) data.lastInboundTo[n] = inboundTo;
  }
  saveState(file, data);
  return data.lastInbound[n];
}

export function replyWindowMs(hours) {
  const n = Number(hours);
  const h = Number.isFinite(n) && n >= 0 ? n : SMS_REPLY_WINDOW_HOURS_DEFAULT;
  return h * 3600000;
}

// Allowlist (env + stored), or a non-STOP inbound inside the reply window.
// STOP blocks either way, including CALLWRIGHT_SMS_POLICY=confirm.
// A permitted-country number outside those gates is ok only as a confirm dry-run.
export function recipientGate(to, {
  allowlist = [],
  allowlistFile,
  file,
  now = new Date(),
  replyWindowHours = SMS_REPLY_WINDOW_HOURS_DEFAULT,
  policy = "allowlist",
  countries,
} = {}) {
  const dest = normalizeE164(to);
  if (!dest) return { ok: false, reason: "invalid_e164" };
  if (isOptedOut(dest, { file })) return { ok: false, reason: "opted_out" };
  if (mergedAllowlist(allowlist, allowlistFile).includes(dest)) return { ok: true, via: "allowlist" };
  const at = loadState(file).lastInbound?.[dest];
  if (at && now.getTime() - Date.parse(at) <= replyWindowMs(replyWindowHours)) return { ok: true, via: "reply_window" };
  if (parseSmsPolicy(policy) === "confirm") {
    const prefixes = countryPrefixes(countries);
    if (!prefixes.some((c) => dest.startsWith(c))) return { ok: false, reason: "country_not_allowed", countries: prefixes };
    return { ok: true, via: "confirm", needsConfirm: true };
  }
  if (at) return { ok: false, reason: "reply_window_closed" };
  return { ok: false, reason: "not_allowlisted" };
}

export function isOptedOut(to, { file } = {}) {
  const n = normalizeE164(to);
  if (!n) return false;
  return Boolean(loadState(file).optedOut[n]);
}

export function formatOutboundSms(body) {
  let text = String(body ?? "").trim();
  const name = smsProgramName();
  if (name && !text.toLowerCase().startsWith(`${name.toLowerCase()}:`)) {
    text = `${name}: ${text}`;
  }
  // Only a real opt-out instruction suppresses the footer. "stop by" or "Stop & Shop" still gets it.
  if (!/\breply\s+stop\b[\s\S]{0,40}\bopt[-\s]?out\b/i.test(text)) {
    const sep = /[.!?]$/.test(text) ? " " : ". ";
    text = `${text}${sep}${SMS_STOP_LINE}`;
  }
  return text;
}

function hasPhone(text) {
  return PHONE_RULES.some(({ re, min }) => {
    const pattern = new RegExp(re.source, re.flags);
    for (const match of text.matchAll(pattern)) {
      if (match[0].replace(/\D/g, "").length >= min) return true;
    }
    return false;
  });
}

export function findBlockedContent(body) {
  const text = String(body ?? "");
  const blocked = [];
  if (URL_RE.test(text)) blocked.push("url");
  if (hasPhone(text)) blocked.push("phone_number");
  return blocked;
}

export function countSegments(body) {
  const text = String(body ?? "");
  const gsm = [...text].every((ch) => GSM7.has(ch));
  const single = gsm ? 160 : 70;
  const multi = gsm ? 153 : 67;
  const n = text.length;
  if (n <= single) return 1;
  return Math.ceil(n / multi);
}

export function createSmsRateLimiter({ intervalMs = SMS_SEGMENT_INTERVAL_MS } = {}) {
  let nextAt = 0;
  return {
    nextAt: () => nextAt,
    tryAcquire(segments, nowMs) {
      const need = Math.max(1, Number(segments) || 1) * intervalMs;
      if (nowMs < nextAt) return false;
      nextAt = nowMs + need;
      return true;
    },
  };
}

const sharedLimiter = createSmsRateLimiter();

function asDate(now) {
  if (now instanceof Date) return now;
  if (typeof now === "number") return new Date(now);
  return new Date();
}

function adjustDaily(file, delta, now) {
  const data = loadState(file);
  const date = now.toISOString().slice(0, 10);
  if (delta < 0 && data.daily.date !== date) return { ok: true, segments: data.daily.segments };
  if (data.daily.date !== date) data.daily = { date, segments: 0 };
  const next = data.daily.segments + delta;
  if (delta > 0 && next > SMS_DAILY_SEGMENT_CAP) return { ok: false, segments: data.daily.segments };
  data.daily.segments = Math.max(0, next);
  saveState(file, data);
  return { ok: true, segments: data.daily.segments };
}

function consentBlock(err) {
  return err?.code === "consent_unreadable" ? { ok: false, reason: "consent_unreadable" } : null;
}

function allowlistBlock(err) {
  return err?.code === "allowlist_unreadable" ? { ok: false, reason: "allowlist_unreadable" } : null;
}

function gateBlock(err) {
  return consentBlock(err) || allowlistBlock(err);
}

function safeError(err, secrets) {
  let msg = String(err?.message || "send failed").slice(0, 300);
  for (const secret of secrets) {
    if (secret && secret.length > 6) msg = msg.split(secret).join("[redacted]");
  }
  const status = err?.status || err?.statusCode;
  return status ? `HTTP ${status}: ${msg}` : msg;
}

export function twilioRestClient({ accountSid, apiKey, apiSecret } = {}) {
  const sid = accountSid || process.env.TWILIO_ACCOUNT_SID;
  const key = apiKey || process.env.TWILIO_API_KEY || process.env.TWILIO_API_KEY_SID;
  const secret = apiSecret || process.env.TWILIO_API_SECRET || process.env.TWILIO_API_KEY_SECRET;
  if (!sid || !key || !secret) return null;
  return twilio(key, secret, { accountSid: sid });
}

function credentialSecrets() {
  return [process.env.TWILIO_API_KEY_SECRET, process.env.TWILIO_API_SECRET, process.env.TWILIO_AUTH_TOKEN].filter(Boolean);
}

// TWILIO_SMS_FROM wins when it is a real E.164 number. An invalid value does
// not fall back to the Messaging Service: a typo must not send on the 10DLC
// path. With no From number, the Messaging Service SID is used as before.
export function resolveSmsTransport({ smsFrom = "", messagingServiceSid = "" } = {}) {
  const rawFrom = String(smsFrom || "").trim();
  // The env value itself must already be canonical E.164. Stripping letters
  // or spaces out of it would hide a bad setting and still send.
  if (rawFrom && !isCanonicalE164(rawFrom)) return { ok: false, reason: "bad_sms_from" };
  if (rawFrom) return { ok: true, mode: "from", from: rawFrom };
  const sid = String(messagingServiceSid || "").trim();
  if (!sid) return { ok: false, reason: "no_messaging_service" };
  if (!MG_SID.test(sid)) return { ok: false, reason: "bad_messaging_service" };
  return { ok: true, mode: "messaging_service", messagingServiceSid: sid };
}

function senderWarning(transport) {
  if (transport.ok) return undefined;
  if (transport.reason === "bad_sms_from") return "TWILIO_SMS_FROM is not an E.164 number, so no text will be sent.";
  return "TWILIO_MESSAGING_SERVICE_SID is not set to a Messaging Service SID, so no text will be sent.";
}

// Send one SMS. `client` is injectable so tests never touch Twilio.
// Returns { ok:true, ... } or { ok:false, reason }. Does not log.
export async function sendOutboundSms({
  to,
  body,
  enabled = false,
  messagingServiceSid = "",
  smsFrom = "",
  allowlist = [],
  client = null,
  consentFile,
  limiter = sharedLimiter,
  now,
  createClient = twilioRestClient,
  waitForRateLimit = false,
  clock = () => new Date(),
  replyWindowHours = SMS_REPLY_WINDOW_HOURS_DEFAULT,
  policy = "allowlist",
  countries,
  allowlistFile,
  // undefined sends to the allowlist and the reply window. false previews.
  // true is required for a confirm-policy number outside those gates.
  confirm,
  // MCP previews an unconfirmed confirm-policy number. notify.sms refuses it.
  previewUnconfirmed = false,
} = {}) {
  if (!enabled) return { ok: false, reason: "outbound_sms_disabled" };
  if (!smsProgramName()) return { ok: false, reason: "no_program_name" };

  const dest = normalizeE164(to);
  if (!dest) return { ok: false, reason: "invalid_e164" };
  const listFile = allowlistFile || smsAllowlistPath({ consentFile });
  const mode = parseSmsPolicy(policy);

  const gateNow = asDate(now);
  let gate;
  try {
    gate = recipientGate(dest, { allowlist, allowlistFile: listFile, file: consentFile, now: gateNow, replyWindowHours, policy: mode, countries });
    if (!gate.ok) return gate;
  } catch (err) {
    const blocked = gateBlock(err);
    if (blocked) return blocked;
    throw err;
  }

  const text = String(body ?? "").trim();
  if (!text) return { ok: false, reason: "empty_body" };
  const formatted = formatOutboundSms(text);
  if (formatted.length > SMS_MAX_BODY_LENGTH) return { ok: false, reason: "too_long" };
  const blocked = findBlockedContent(formatted);
  if (blocked.length) return { ok: false, reason: "rejected_content", blocked };

  const transport = resolveSmsTransport({ smsFrom, messagingServiceSid });
  if (!transport.ok) return { ok: false, reason: transport.reason };

  const segments = countSegments(formatted);
  // Preview before the rate limit so a dry run does not spend a segment slot.
  const wantsPreview = confirm === false || (gate.needsConfirm && confirm !== true && previewUnconfirmed);
  if (gate.needsConfirm && confirm !== true && !wantsPreview) return { ok: false, reason: "confirmation_required" };
  if (wantsPreview) {
    return {
      ok: true,
      dry_run: true,
      to: dest,
      body: formatted,
      segments,
      via: gate.via,
      policy: mode,
      next: "Show this preview to the user and get their explicit yes. Only then call send_sms again with the same args plus confirm:true.",
    };
  }

  let sentAt = asDate(now);
  let waited = false;
  const deadline = Date.now() + 10000;
  while (!limiter.tryAcquire(segments, waited ? Date.now() : sentAt.getTime())) {
    const delay = limiter.nextAt() - Date.now();
    if (!waitForRateLimit || delay < 0 || Date.now() + delay > deadline) {
      return { ok: false, reason: "rate_limited", segments };
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
    waited = true;
  }
  if (waited) sentAt = asDate(clock());

  // A STOP, a removed allowlist entry, or a reply window that closed during
  // the wait must not go out. confirm:true already approved a confirm-policy
  // send. Anything else that now needs confirmation is refused, including notify.sms.
  try {
    const again = recipientGate(dest, { allowlist, allowlistFile: listFile, file: consentFile, now: sentAt, replyWindowHours, policy: mode, countries });
    if (!again.ok) return again;
    if (again.needsConfirm && confirm !== true) return { ok: false, reason: "confirmation_required" };
  } catch (err) {
    const blocked = gateBlock(err);
    if (blocked) return blocked;
    throw err;
  }

  let daily;
  try { daily = adjustDaily(consentFile, segments, sentAt); }
  catch (err) {
    const blocked = consentBlock(err);
    if (blocked) return blocked;
    throw err;
  }
  if (!daily.ok) return { ok: false, reason: "daily_cap", segments };

  const releaseDaily = () => {
    try { adjustDaily(consentFile, -segments, sentAt); } catch { /* leave the newer day's count alone */ }
  };

  const tw = client || createClient();
  if (!tw?.messages?.create) {
    releaseDaily();
    return { ok: false, reason: "no_twilio_credentials" };
  }

  try {
    // From and MessagingServiceSid are mutually exclusive. A reply to someone
    // who texted the toll-free number uses TWILIO_SMS_FROM, the same From as
    // every other send while that variable is set.
    const message = await tw.messages.create(transport.mode === "from"
      ? { to: dest, from: transport.from, body: formatted }
      : { to: dest, messagingServiceSid: transport.messagingServiceSid, body: formatted });
    return {
      ok: true,
      to: dest,
      segments,
      body: formatted,
      message_sid: message?.sid || null,
    };
  } catch (err) {
    // 4xx means Twilio refused the message. A timeout or reset may mean it was accepted.
    const status = Number(err?.status || err?.statusCode || 0);
    if (status >= 400 && status < 500) releaseDaily();
    const error = safeError(err, credentialSecrets());
    const hint = /30034|a2p|campaign|unregistered/i.test(error)
      ? "The carrier has not approved this messaging campaign yet. Texts fail until it is approved."
      : undefined;
    return { ok: false, reason: "send_failed", error, hint };
  }
}

export function outboundSmsStatus({
  enabled = false,
  messagingServiceSid = "",
  smsFrom = "",
  allowlist = [],
  allowlistFile,
  replyWindowHours = SMS_REPLY_WINDOW_HOURS_DEFAULT,
  policy = "allowlist",
  countries,
} = {}) {
  const staticList = canonicalAllowlist(allowlist);
  let dynamicList = [];
  let dynamic_allowlist_unreadable = false;
  // Only touch the disk when a path is passed. A missing file is an empty list.
  if (allowlistFile) {
    try {
      dynamicList = dynamicNumbers(allowlistFile);
    } catch (err) {
      if (err?.code !== "allowlist_unreadable") throw err;
      dynamic_allowlist_unreadable = true;
    }
  }
  const merged = [];
  for (const n of [...staticList, ...dynamicList]) {
    if (!merged.includes(n)) merged.push(n);
  }
  const transport = resolveSmsTransport({ smsFrom, messagingServiceSid });
  const messaging_service_set = MG_SID.test(String(messagingServiceSid || "").trim());
  const sms_from_set = transport.ok && transport.mode === "from";
  const sender = sms_from_set ? "from" : (transport.ok ? "messaging_service" : "none");
  const on = Boolean(enabled);
  const hours = Number.isFinite(Number(replyWindowHours)) && Number(replyWindowHours) >= 0 ? Number(replyWindowHours) : SMS_REPLY_WINDOW_HOURS_DEFAULT;
  const mode = parseSmsPolicy(policy);
  // An empty allowlist can still text: a reply inside the window, or confirm mode.
  const canAddress = merged.length > 0 || hours > 0 || mode === "confirm";
  return {
    enabled: on,
    messaging_service_set,
    sms_from_set,
    sender,
    allowlist_count: merged.length,
    static_allowlist_count: staticList.length,
    dynamic_allowlist_count: dynamic_allowlist_unreadable ? null : dynamicList.length,
    dynamic_allowlist_unreadable,
    reply_window_hours: hours,
    policy: mode,
    countries: countryPrefixes(countries),
    program_name_set: Boolean(smsProgramName()),
    ready: on && Boolean(smsProgramName()) && sender !== "none" && canAddress,
  };
}

// Per-call "text me when it's done". The call still completes when this cannot send.
export function planCallNotify(notify, {
  allowlist = [],
  allowlistFile,
  enabled = false,
  messagingServiceSid = "",
  smsFrom = "",
  consentFile,
  businessNumber = "",
  dialTo = "",
  replyWindowHours = SMS_REPLY_WINDOW_HOURS_DEFAULT,
  policy = "allowlist",
  countries,
  now = new Date(),
} = {}) {
  if (!notify?.sms) return { notify: null, warning: undefined };
  const listFile = allowlistFile || smsAllowlistPath({ consentFile });
  let allowed;
  try {
    allowed = mergedAllowlist(allowlist, listFile);
  } catch (err) {
    if (err?.code !== "allowlist_unreadable") throw err;
    const explicit = String(notify.to || "").trim();
    return { notify: { sms: true, to: explicit }, warning: "SMS allowlist could not be read, so no text will be sent." };
  }
  const explicit = String(notify.to || "").trim();
  const normalized = explicit ? normalizeE164(explicit) : (allowed.length === 1 ? allowed[0] : null);
  let warning;
  if (!normalized) {
    warning = explicit
      ? "notify.to is not an E.164 number, so no text will be sent."
      : "notify.sms was requested but no number is known. Pass notify.to, or set exactly one number in CALLWRIGHT_SMS_ALLOWLIST.";
  } else if (!enabled) {
    warning = "Outbound SMS is off (CALLWRIGHT_ENABLE_OUTBOUND_SMS is not 1). The call can still be placed; no text will be sent.";
  } else {
    let eligible = false;
    try {
      const gate = recipientGate(normalized, { allowlist, allowlistFile: listFile, file: consentFile, replyWindowHours, policy, countries, now });
      // Confirm-policy numbers still need send_sms's confirm:true. A call notification does not send them.
      eligible = gate.ok && !gate.needsConfirm;
      if (!eligible) {
        if (gate.reason === "opted_out") warning = "That number opted out (STOP). They can text START to re-enable. No text will be sent.";
        else if (gate.reason === "consent_unreadable") warning = "SMS consent state could not be read, so no text will be sent.";
        else warning = "That number is not on CALLWRIGHT_SMS_ALLOWLIST and has not texted within the reply window, so no text will be sent.";
      }
    } catch (err) {
      if (err?.code === "allowlist_unreadable") warning = "SMS allowlist could not be read, so no text will be sent.";
      else if (err?.code !== "consent_unreadable") throw err;
      else warning = "SMS consent state could not be read, so no text will be sent.";
    }
    // Same checks whether the number is allowlisted or inside the reply window.
    if (eligible) {
      const problem = !smsProgramName() ? "CALLWRIGHT_SMS_PROGRAM_NAME is not set, so no text will be sent."
        : senderWarning(resolveSmsTransport({ smsFrom, messagingServiceSid }));
      if (problem) warning = problem;
    }
    if (eligible && !warning && dialTo && businessNumber && sameNumber(dialTo, businessNumber) && sameNumber(dialTo, normalized)) {
      warning = "That number is the business being called, so no text will be sent.";
    }
  }
  return { notify: { sms: true, to: normalized || explicit }, warning };
}

const STATUS_PHRASE = {
  booked: "booked",
  completed: "done",
  info_gathered: "information gathered",
  message_left: "message left",
  partial: "partially completed",
  answered_unverified: "answered, not fully verified",
  closed: "office closed, call back",
  voicemail: "reached voicemail",
  callback_needed: "callback needed",
  needs_follow_up: "follow-up needed",
  escalated: "escalated",
  failed: "not completed",
  unknown: "outcome unknown",
  "no-answer": "no answer",
  no_answer: "no answer",
  busy: "line was busy",
  canceled: "canceled",
};

export function buildCallNotifyBody(record) {
  const business = String(record?.job?.business_name || "Your call").replace(/\s+/g, " ").trim() || "Your call";
  const status = record?.analysis?.outcome?.status || record?.finalStatus || "finished";
  const phrase = STATUS_PHRASE[status] || String(status).replace(/[_-]+/g, " ");
  const named = `${business}: ${phrase}.`;
  // A name like "Hotels.com" would make the whole text fail the no-links check.
  if (findBlockedContent(formatOutboundSms(named)).length) return `Your call: ${phrase}.`;
  return named;
}

export function notifyIntentFromJob(job) {
  if (!job?.notify?.sms) return null;
  return { sms: true, to: String(job.notify.to || "") };
}

// Fire-and-forget hook for a finished call. Never throws.
export async function notifyCallFinished(record, {
  enabled = false,
  messagingServiceSid = "",
  smsFrom = "",
  allowlist = [],
  client = null,
  consentFile,
  allowlistFile,
  limiter,
  now,
  log = () => {},
  replyWindowHours = SMS_REPLY_WINDOW_HOURS_DEFAULT,
  policy = "allowlist",
  countries,
} = {}) {
  try {
    const want = record?.notify;
    if (!want?.sms) return { sent: false, reason: "not_requested" };
    if (!enabled) return { sent: false, reason: "outbound_sms_disabled" };
    const listFile = allowlistFile || smsAllowlistPath({ consentFile });
    let allowed;
    try {
      allowed = mergedAllowlist(allowlist, listFile);
    } catch (err) {
      if (err?.code !== "allowlist_unreadable") throw err;
      return { sent: false, reason: "allowlist_unreadable" };
    }
    const to = String(want.to || "").trim() || (allowed.length === 1 ? allowed[0] : "");
    if (!to) return { sent: false, reason: "no_number" };
    if (!record.testCall && record.to && sameNumber(record.to, to)) return { sent: false, reason: "self_call" };
    const result = await sendOutboundSms({
      to,
      body: buildCallNotifyBody(record),
      enabled: true,
      messagingServiceSid,
      smsFrom,
      allowlist,
      allowlistFile: listFile,
      client,
      consentFile,
      limiter,
      now,
      waitForRateLimit: true,
      replyWindowHours,
      policy,
      countries,
    });
    const sentOk = Boolean(result.ok && !result.dry_run);
    log("sms.notify", {
      sent: sentOk,
      reason: sentOk ? undefined : (result.reason || "confirmation_required"),
      to: maskNumber(result.to || to),
      message_sid: result.message_sid,
    });
    if (!sentOk) return { sent: false, reason: result.reason || "confirmation_required", blocked: result.blocked };
    return { sent: true, to: result.to, message_sid: result.message_sid, segments: result.segments };
  } catch {
    log("sms.notify", { sent: false, reason: "send_failed" });
    return { sent: false, reason: "send_failed" };
  }
}
