// Start a Claude scheduled task for every inbound text, so Claude can decide
// whether to notify the owner. Off unless CALLWRIGHT_TEXT_CHECK_URL and
// CALLWRIGHT_TEXT_CHECK_TOKEN are set (the task's API trigger), and SMS
// reading is on, because the text's words leave this server.
//
// API: https://platform.claude.com/docs/en/api/claude-code/routines-fire
import { randomUUID } from "node:crypto";
import { getCall, sameNumber } from "./store.mjs";
import { postWithRetry } from "./webhook.mjs";

// Only Anthropic's fire endpoint: the token must never go to another host.
const FIRE_URL = /^https:\/\/api\.anthropic\.com\/v1\/claude_code\/routines\/trig_[A-Za-z0-9]+\/fire$/;

export function parseTextCheckConfig(env = process.env) {
  const url = String(env.CALLWRIGHT_TEXT_CHECK_URL || "").trim();
  const token = String(env.CALLWRIGHT_TEXT_CHECK_TOKEN || "").trim();
  const off = (problem) => ({ url: "", token: "", enabled: false, ...(problem && { problem }) });
  if (!url && !token) return off();
  if (!FIRE_URL.test(url)) return off("CALLWRIGHT_TEXT_CHECK_URL must be a Claude scheduled task's Fire URL");
  if (!token || /\s/.test(token)) return off("CALLWRIGHT_TEXT_CHECK_TOKEN must be that task's API token");
  if (env.CALLWRIGHT_ENABLE_SMS_READ !== "1") return off("the text check needs CALLWRIGHT_ENABLE_SMS_READ=1");
  return { url, token, enabled: true };
}

// What the check sees: the text, and the call it may be answering.
export function textCheckPayload(sms, { ownerNumber = "", findCall = getCall } = {}) {
  let call = null;
  try { call = sms.relatedCallId ? findCall(sms.relatedCallId) : null; } catch { /* store unreadable: send without it */ }
  return {
    from: sms.from || null,
    received_at: sms.receivedAt,
    body: sms.body ?? "",
    media_count: sms.numMedia || 0,
    from_owner: sameNumber(sms.from, ownerNumber),
    related_call: call ? {
      business: call.job?.business_name || null,
      purpose: call.job?.objective || null,
      placed_at: call.startedAt || null,
    } : null,
  };
}

// Returns (sms) => Promise, or null when off. Never throws.
export function createTextCheck(cfg, { ownerNumber, findCall, ...options } = {}) {
  if (!cfg?.enabled) return null;
  return async (sms) => {
    try {
      return await postWithRetry(cfg.url, {
        timeoutMs: 20000,   // the endpoint answers once the session exists
        ...options, logName: "text_check", event: "sms.received", id: sms.messageSid || randomUUID(),
        rawBody: JSON.stringify({ text: JSON.stringify(textCheckPayload(sms, { ownerNumber, findCall })) }),
        headers: () => ({ authorization: `Bearer ${cfg.token}`, "anthropic-version": "2023-06-01" }),
      });
    } catch {
      return { ok: false };
    }
  };
}
