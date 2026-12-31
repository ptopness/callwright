// Configuration: env (.env in the current folder, else the package root) + the
// same config.json the Retell server uses. Nothing personal is hardcoded; every value has a
// neutral default so a fresh clone works after filling in .env.
import { readFileSync } from "node:fs";
import path from "node:path";
import dotenv from "dotenv";
import { REPO_ROOT } from "./brief.mjs";
import { SMS_REPLY_WINDOW_HOURS_DEFAULT, normalizeE164, parseSmsAllowlist, parseSmsCountries, parseSmsPolicy } from "./sms-allowlist.mjs";
import { callerIdConfig } from "./caller-id.mjs";
import { parseMcpTokens } from "./tokens.mjs";
import { parseWebhookConfig } from "./webhook.mjs";

dotenv.config({ path: [path.resolve(".env"), path.join(REPO_ROOT, ".env")], quiet: true });
// Our .env uses Callwright's names; Agent Connect reads its own.
process.env.TWILIO_API_KEY ??= process.env.TWILIO_API_KEY_SID;
process.env.TWILIO_API_SECRET ??= process.env.TWILIO_API_KEY_SECRET;

function loadConfigJson() {
  // Same lookup order as the main server: DATA_DIR volume, then repo root.
  const dataDir = process.env.CALLWRIGHT_DATA_DIR || process.env.DATA_DIR;
  const candidates = [dataDir && path.join(dataDir, "config.json"), path.resolve("config.json"), path.join(REPO_ROOT, "config.json")].filter(Boolean);
  for (const p of candidates) {
    try { return JSON.parse(readFileSync(p, "utf8")); } catch { /* try next */ }
  }
  return {};
}

function smsReplyWindowHours(raw) {
  if (raw == null || String(raw).trim() === "") return SMS_REPLY_WINDOW_HOURS_DEFAULT;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return SMS_REPLY_WINDOW_HOURS_DEFAULT;
  return n;
}

const cfg = loadConfigJson();
const env = process.env;

export const config = {
  // Who the agent works for. Used by the inbound message-taker ("taking messages for X").
  outboundName: env.CALLWRIGHT_OUTBOUND_NAME?.trim(),
  ownerObjectPronoun: env.CALLWRIGHT_OWNER_OBJECT_PRONOUN?.trim(),
  principalName: (env.CALLWRIGHT_PRINCIPAL_NAME || cfg.principal?.name || "").trim(),
  // Inbound message goals (config.json `inbound.goals`), else the built-in defaults.
  inboundGoals: Array.isArray(cfg.inbound?.goals) ? cfg.inbound.goals.filter((g) => typeof g === "string" && g.trim()) : null,
  // How long after an outbound call a call from that number counts as a callback.
  callbackWindowDays: Number(env.CALLWRIGHT_CALLBACK_WINDOW_DAYS || cfg.inbound?.callback_window_days || 14),
  // IANA time zone for resolving "next Tuesday at 3" in inbound messages.
  timezone: env.CALLWRIGHT_TIMEZONE || cfg.principal?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone,

  twilio: {
    accountSid: env.TWILIO_ACCOUNT_SID,
    authToken: env.TWILIO_AUTH_TOKEN,
    apiKey: env.TWILIO_API_KEY,
    apiSecret: env.TWILIO_API_SECRET,
    phoneNumber: env.TWILIO_PHONE_NUMBER,
    ...callerIdConfig(env),
    publicDomain: env.TWILIO_VOICE_PUBLIC_DOMAIN,
  },
  openaiKey: env.OPENAI_API_KEY,
  silentIvrV2: env.CALLWRIGHT_SILENT_IVR_V2 === "1",
  recordStopRules: env.CALLWRIGHT_RECORD_STOP_RULES === "1",

  models: {
    live: env.CALLWRIGHT_LIVE_MODEL || "gpt-live-1",
    delegate: env.CALLWRIGHT_DELEGATE_MODEL || "gpt-5.6-terra",
    analysis: env.CALLWRIGHT_ANALYSIS_MODEL || "gpt-5.6-terra",
    voice: env.CALLWRIGHT_VOICE || "marin",
    speech: env.CALLWRIGHT_SPEECH_MODEL || "gpt-audio-1.5",   // records the fixed lines around a pickup
  },

  port: Number(env.PORT || 8000),
  // MCP auth: one token per assistant, CALLWRIGHT_MCP_TOKENS="claude:<token>,grok:<token>" (revoke one
  // by removing it). CALLWRIGHT_MCP_TOKEN still works as a single token named "default".
  // None set = only direct loopback clients (requests via ngrok/proxies are refused).
  mcpTokens: parseMcpTokens(env),
  notesClients: (env.CALLWRIGHT_NOTES_CLIENTS || "").split(",").map(x => x.trim()).filter(Boolean),
  // Reading stored texts (may contain one-time codes) is a separate, opt-in permission.
  smsReadEnabled: env.CALLWRIGHT_ENABLE_SMS_READ === "1",
  // Sending texts is off until this is "1". A send also needs either
  // TWILIO_SMS_FROM or a Messaging Service SID, and a recipient on the
  // allowlist, inside the reply window, or (confirm policy) in an allowed country.
  outboundSms: env.CALLWRIGHT_ENABLE_OUTBOUND_SMS === "1",
  messagingServiceSid: (env.TWILIO_MESSAGING_SERVICE_SID || "").trim(),
  // When set to an E.164 number, outbound texts use From=this instead of the
  // Messaging Service.
  smsFrom: (env.TWILIO_SMS_FROM || "").trim(),
  // Toll-free (or other) numbers answered on the same /twiml and /sms webhooks.
  extraNumbers: parseSmsAllowlist(env.TWILIO_EXTRA_NUMBERS),
  smsAllowlist: parseSmsAllowlist(env.CALLWRIGHT_SMS_ALLOWLIST),
  smsReplyWindowHours: smsReplyWindowHours(env.CALLWRIGHT_SMS_REPLY_WINDOW_HOURS),
  // allowlist: static env list + dynamic file + reply window.
  // confirm: send_sms may also text CALLWRIGHT_SMS_COUNTRIES after confirm:true.
  smsPolicy: parseSmsPolicy(env.CALLWRIGHT_SMS_POLICY),
  smsCountries: parseSmsCountries(env.CALLWRIGHT_SMS_COUNTRIES),
  // Push inbound texts and finished calls to CALLWRIGHT_WEBHOOK_URL (signed with CALLWRIGHT_WEBHOOK_SECRET). Off when unset.
  webhook: parseWebhookConfig(env),
  // Owner mobile for a warm handoff. The live app's secret is
  // CALLWRIGHT_HANDOFF_TARGET. CALLWRIGHT_HANDOFF_NUMBER and
  // CALLWRIGHT_OWNER_NUMBER are aliases. Empty disables the feature.
  handoffTarget: (env.CALLWRIGHT_HANDOFF_TARGET || env.CALLWRIGHT_HANDOFF_NUMBER || env.CALLWRIGHT_OWNER_NUMBER || "").trim(),
  handoffNumber: normalizeE164(env.CALLWRIGHT_HANDOFF_TARGET || env.CALLWRIGHT_HANDOFF_NUMBER || env.CALLWRIGHT_OWNER_NUMBER || "") || "",
  handoffScreenFirst: env.CALLWRIGHT_HANDOFF_SCREEN_FIRST === "1",
  // The assistant's voice for fixed pickup lines. "twilio" keeps Twilio's own.
  handoffVoice: env.CALLWRIGHT_HANDOFF_VOICE?.trim().toLowerCase() === "twilio" ? "twilio" : "assistant",
  handoffSms: env.CALLWRIGHT_HANDOFF_SMS === "1",
  handoffLiveAppSid: env.CALLWRIGHT_LIVE_HANDOFF_APP_SID?.trim(),
  handoffLiveRouteKey: env.CALLWRIGHT_LIVE_HANDOFF_ROUTE_KEY?.trim(),
  handoffWebhook: parseWebhookConfig({
    CALLWRIGHT_WEBHOOK_URL: env.CALLWRIGHT_HANDOFF_WEBHOOK_URL,
    CALLWRIGHT_WEBHOOK_SECRET: env.CALLWRIGHT_WEBHOOK_SECRET,
  }),
};

export const REQUIRED_ENV = [
  "TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_API_KEY_SID", "TWILIO_API_KEY_SECRET",
  "TWILIO_PHONE_NUMBER", "TWILIO_VOICE_PUBLIC_DOMAIN", "OPENAI_API_KEY",
];

export function missingEnv() {
  return REQUIRED_ENV.filter((n) => !process.env[n]);
}

// What this provider can and can't do, reported to MCP clients so they don't
// find out mid-call. Mirrors issue #2's gap list.
export const CAPABILITIES = {
  provider: "gpt-live+twilio",
  outbound_calls: true,
  inbound_calls: true,
  inbound_sms: true,
  outbound_sms: env.CALLWRIGHT_ENABLE_OUTBOUND_SMS === "1", // off unless explicitly enabled
  dtmf: true,                   // outbound keypad tones via Twilio Media Streams
  model_tools: false,           // GPT-Live never delegated on tests; hang-up is code-driven
  concurrent_calls: 1,          // Agent Connect tools get no call context
  languages: ["en"],            // Japanese untested
};
