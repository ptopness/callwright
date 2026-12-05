// Outbound SMS through a Twilio Messaging Service (A2P 10DLC).
//
// Off unless CALLWRIGHT_ENABLE_OUTBOUND_SMS=1. Recipients must be on
// CALLWRIGHT_SMS_ALLOWLIST (comma-separated E.164, default empty) and must not
// have texted STOP. The campaign registers no links and no phone numbers, so
// those are rejected. Throughput is capped at 1 segment/second and 3,000
// segments/UTC-day. Nothing here places a call or talks to Retell.
//
// The program name is the registered campaign name. It is not a secret; the
// Messaging Service SID and Twilio credentials stay in the environment.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import twilio from "twilio";
import { RESULTS_DIR, maskNumber, sameNumber } from "./store.mjs";

export const SMS_PROGRAM_NAME = "Phil Topness Personal Assistant";
export const SMS_STOP_LINE = "Reply STOP to opt out.";
export const SMS_SEGMENT_INTERVAL_MS = 1000;
export const SMS_DAILY_SEGMENT_CAP = 3000;
export const SMS_MAX_BODY_LENGTH = 1600;

const E164 = /^\+[1-9]\d{6,14}$/;
const MG_SID = /^MG[0-9a-fA-F]{32}$/;

// Whole-message keywords only, matching carrier STOP/START handling.
const OPT_OUT_WORDS = new Set(["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT"]);
const OPT_IN_WORDS = new Set(["START", "UNSTOP"]);

const URL_RE = /(?:https?:\/\/|www\.)\S+|\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b|\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|co|gov|edu|us|uk|info|biz|me|ai|ly|link|app|dev|cloud)\b/i;
const PHONE_RES = [
  /\+\d{8,15}/,
  /(?:\+?1[\s.-]*)?(?:\(\d{3}\)|\b\d{3})[\s.-]+\d{3}[\s.-]+\d{4}\b/,
  /\b\d{10,15}\b/,
];

// GSM-7 basic set. Anything else is counted as UCS-2, which over-counts a
// little for extension characters and keeps the daily cap on the safe side.
const GSM7_CHARS = "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";
const GSM7 = new Set(GSM7_CHARS);

export function smsConsentPath(file) {
  return file || path.join(RESULTS_DIR, "sms-consent.json");
}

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
  return { optedOut: {}, daily: { date: "", segments: 0 } };
}

function loadState(file) {
  try {
    const raw = JSON.parse(readFileSync(smsConsentPath(file), "utf8"));
    return {
      optedOut: raw?.optedOut && typeof raw.optedOut === "object" ? raw.optedOut : {},
      daily: raw?.daily && typeof raw.daily === "object" ? { date: String(raw.daily.date || ""), segments: Number(raw.daily.segments) || 0 } : { date: "", segments: 0 },
    };
  } catch {
    return emptyState();
  }
}

function saveState(file, data) {
  const p = smsConsentPath(file);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(data, null, 2));
}

export function applySmsConsent(from, classified, { file, now = new Date() } = {}) {
  if (!classified || (classified.kind !== "stop" && classified.kind !== "start")) return null;
  const n = normalizeE164(from);
  if (!n) return null;
  const data = loadState(file);
  if (classified.kind === "stop") data.optedOut[n] = { at: now.toISOString(), keyword: classified.word };
  else delete data.optedOut[n];
  saveState(file, data);
  return classified.kind;
}

export function isOptedOut(to, { file } = {}) {
  const n = normalizeE164(to);
  if (!n) return false;
  return Boolean(loadState(file).optedOut[n]);
}

export function formatOutboundSms(body) {
  let text = String(body ?? "").trim();
  if (!text.toLowerCase().startsWith(SMS_PROGRAM_NAME.toLowerCase())) {
    text = `${SMS_PROGRAM_NAME}: ${text}`;
  }
  if (!/\bstop\b/i.test(text)) {
    const sep = /[.!?]$/.test(text) ? " " : ". ";
    text = `${text}${sep}${SMS_STOP_LINE}`;
  }
  return text;
}

export function findBlockedContent(body) {
  const text = String(body ?? "");
  const blocked = [];
  if (URL_RE.test(text)) blocked.push("url");
  if (PHONE_RES.some((re) => re.test(text))) blocked.push("phone_number");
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

export function createSmsRateLimiter() {
  let nextAt = 0;
  return {
    tryAcquire(segments, nowMs) {
      const need = Math.max(1, Number(segments) || 1) * SMS_SEGMENT_INTERVAL_MS;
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
  if (data.daily.date !== date) data.daily = { date, segments: 0 };
  const next = data.daily.segments + delta;
  if (delta > 0 && next > SMS_DAILY_SEGMENT_CAP) return { ok: false, segments: data.daily.segments };
  data.daily.segments = Math.max(0, next);
  saveState(file, data);
  return { ok: true, segments: data.daily.segments };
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

// Send one SMS. `client` is injectable so tests never touch Twilio.
// Returns { ok:true, ... } or { ok:false, reason }. Does not log.
export async function sendOutboundSms({
  to,
  body,
  enabled = false,
  messagingServiceSid = "",
  allowlist = [],
  client = null,
  consentFile,
  limiter = sharedLimiter,
  now,
  createClient = twilioRestClient,
} = {}) {
  if (!enabled) return { ok: false, reason: "outbound_sms_disabled" };

  const dest = normalizeE164(to);
  if (!dest) return { ok: false, reason: "invalid_e164" };

  const allowed = canonicalAllowlist(allowlist);
  if (!allowed.includes(dest)) return { ok: false, reason: "not_allowlisted" };
  if (isOptedOut(dest, { file: consentFile })) return { ok: false, reason: "opted_out" };

  const text = String(body ?? "").trim();
  if (!text) return { ok: false, reason: "empty_body" };
  const formatted = formatOutboundSms(text);
  if (formatted.length > SMS_MAX_BODY_LENGTH) return { ok: false, reason: "too_long" };
  const blocked = findBlockedContent(formatted);
  if (blocked.length) return { ok: false, reason: "rejected_content", blocked };

  const sid = String(messagingServiceSid || "").trim();
  if (!sid) return { ok: false, reason: "no_messaging_service" };
  if (!MG_SID.test(sid)) return { ok: false, reason: "bad_messaging_service" };

  const segments = countSegments(formatted);
  const at = asDate(now);
  const daily = adjustDaily(consentFile, segments, at);
  if (!daily.ok) return { ok: false, reason: "daily_cap", segments };

  if (!limiter.tryAcquire(segments, at.getTime())) {
    adjustDaily(consentFile, -segments, at);
    return { ok: false, reason: "rate_limited", segments };
  }

  const tw = client || createClient();
  if (!tw?.messages?.create) {
    adjustDaily(consentFile, -segments, at);
    return { ok: false, reason: "no_twilio_credentials" };
  }

  try {
    const message = await tw.messages.create({
      to: dest,
      messagingServiceSid: sid,
      body: formatted,
    });
    return {
      ok: true,
      to: dest,
      segments,
      body: formatted,
      message_sid: message?.sid || null,
    };
  } catch (err) {
    adjustDaily(consentFile, -segments, at);
    const error = safeError(err, credentialSecrets());
    const hint = /30034|a2p|campaign|unregistered/i.test(error)
      ? "The carrier has not approved this messaging campaign yet. Texts fail until it is approved."
      : undefined;
    return { ok: false, reason: "send_failed", error, hint };
  }
}

export function outboundSmsStatus({ enabled = false, messagingServiceSid = "", allowlist = [] } = {}) {
  const count = canonicalAllowlist(allowlist).length;
  const messaging_service_set = MG_SID.test(String(messagingServiceSid || "").trim());
  const on = Boolean(enabled);
  return {
    enabled: on,
    messaging_service_set,
    allowlist_count: count,
    ready: on && messaging_service_set && count > 0,
  };
}

// Per-call "text me when it's done". The call still completes when this cannot send.
export function planCallNotify(notify, {
  allowlist = [],
  enabled = false,
  messagingServiceSid = "",
  consentFile,
  businessNumber = "",
  dialTo = "",
} = {}) {
  if (!notify?.sms) return { notify: null, warning: undefined };
  const allowed = canonicalAllowlist(allowlist);
  const explicit = String(notify.to || "").trim();
  const normalized = explicit ? normalizeE164(explicit) : (allowed.length === 1 ? allowed[0] : null);
  let warning;
  if (!normalized) {
    warning = explicit
      ? "notify.to is not an E.164 number, so no text will be sent."
      : "notify.sms was requested but no number is known. Pass notify.to, or set exactly one number in CALLWRIGHT_SMS_ALLOWLIST.";
  } else if (!enabled) {
    warning = "Outbound SMS is off (CALLWRIGHT_ENABLE_OUTBOUND_SMS is not 1). The call can still be placed; no text will be sent.";
  } else if (!allowed.includes(normalized)) {
    warning = "That number is not on CALLWRIGHT_SMS_ALLOWLIST, so no text will be sent.";
  } else if (!MG_SID.test(String(messagingServiceSid || "").trim())) {
    warning = "TWILIO_MESSAGING_SERVICE_SID is not set to a Messaging Service SID, so no text will be sent.";
  } else if (isOptedOut(normalized, { file: consentFile })) {
    warning = "That number opted out (STOP). They can text START to re-enable. No text will be sent.";
  } else if (dialTo && businessNumber && sameNumber(dialTo, businessNumber) && sameNumber(dialTo, normalized)) {
    warning = "That number is the business being called, so no text will be sent.";
  }
  return { notify: { sms: true, to: normalized || explicit }, warning };
}

const STATUS_PHRASE = {
  booked: "booked",
  completed: "done",
  voicemail: "left a voicemail",
  callback_needed: "callback needed",
  escalated: "escalated",
  failed: "not completed",
  unknown: "outcome unknown",
  "no-answer": "no answer",
  busy: "line was busy",
  canceled: "canceled",
};

export function buildCallNotifyBody(record) {
  const business = String(record?.job?.business_name || "Your call").replace(/\s+/g, " ").trim() || "Your call";
  const status = record?.analysis?.outcome?.status || record?.finalStatus || "finished";
  const phrase = STATUS_PHRASE[status] || String(status).replace(/[_-]+/g, " ");
  return `${business}: ${phrase}.`;
}

export function notifyIntentFromJob(job) {
  if (!job?.notify?.sms) return null;
  return { sms: true, to: String(job.notify.to || "") };
}

// Fire-and-forget hook for a finished call. Never throws.
export async function notifyCallFinished(record, {
  enabled = false,
  messagingServiceSid = "",
  allowlist = [],
  client = null,
  consentFile,
  limiter,
  now,
  log = () => {},
} = {}) {
  try {
    const want = record?.notify;
    if (!want?.sms) return { sent: false, reason: "not_requested" };
    if (!enabled) return { sent: false, reason: "outbound_sms_disabled" };
    const allowed = canonicalAllowlist(allowlist);
    const to = String(want.to || "").trim() || (allowed.length === 1 ? allowed[0] : "");
    if (!to) return { sent: false, reason: "no_number" };
    if (!record.testCall && record.to && sameNumber(record.to, to)) return { sent: false, reason: "self_call" };
    const result = await sendOutboundSms({
      to,
      body: buildCallNotifyBody(record),
      enabled: true,
      messagingServiceSid,
      allowlist,
      client,
      consentFile,
      limiter,
      now,
    });
    log("sms.notify", {
      sent: Boolean(result.ok),
      reason: result.ok ? undefined : result.reason,
      to: maskNumber(result.to || to),
      message_sid: result.message_sid,
    });
    if (!result.ok) return { sent: false, reason: result.reason, blocked: result.blocked };
    return { sent: true, to: result.to, message_sid: result.message_sid, segments: result.segments };
  } catch {
    log("sms.notify", { sent: false, reason: "send_failed" });
    return { sent: false, reason: "send_failed" };
  }
}
