import { inboundCallerId } from "./inbound.mjs";
import { countSegments, formatOutboundSms, sendOutboundSms, SMS_STOP_LINE } from "./outbound-sms.mjs";
import { isCanonicalE164 } from "./sms-allowlist.mjs";
import { maskNumber } from "./store.mjs";

// Alerts may appear on a lock screen. Never include rule evidence or objectives.
function label(value) {
  if (typeof value !== "string") return "";
  const text = value.trim();
  return text.length <= 32 && /^\p{L}[\p{L}\p{M}'’-]*(?: [\p{L}\p{M}'’-]+){0,3}$/u.test(text) ? text : "";
}

// The one description of a ringing handoff, for incoming and outgoing calls.
export function ownerAlert({ to, source, call, screening }) {
  return {
    to, source, callerId: call?.callerId,
    label: call?.hybrid ? call.job?.business_name : screening?.name,
    reason: screening?.omitSmsReason ? undefined : screening?.reason,
    organization: source === "callback_rule" ? call?.callback?.businessName : screening?.organization,
  };
}

export function handoffSmsBody(event) {
  const hybrid = event.source === "hybrid";
  const expected = ["callback_rule", "saved_rule"].includes(event.source);
  const id = hybrid ? null : inboundCallerId(event.callerId);
  const what = hybrid ? "Reached a person" : expected ? "Expected callback" :
    event.source === "screened_caller" ? "Caller requested you" : "Incoming handoff";
  const base = what + (id ? " (" + maskNumber(id) + ")" : "");
  const name = label(event.label);
  const who = [...new Set([name, label(event.organization)].filter(Boolean))].join(" at ");
  const reason = event.reason;
  const detail = event.source === "screened_caller" && typeof reason === "string" && reason.length <= 48 &&
    /^\p{L}[\p{L}\p{M}'’ -]*$/u.test(reason) ? reason : "";
  // Append the trusted footer before formatting. Caller content cannot suppress it.
  const format = (...parts) => formatOutboundSms(parts.filter(Boolean).join(" - ").replaceAll("’", "'") + ". " + SMS_STOP_LINE);
  return [format(base, who, detail), format(base, name, detail), format(base, who),
    format(base, name), format(base, detail), format(base)].find(text => countSegments(text) === 1);
}

export function createHandoffSms(config, { client, log }) {
  const owner = config.handoffTarget;
  if (!config.handoffSms || !config.outboundSms || !isCanonicalE164(owner) ||
      !Array.isArray(config.twilio?.callerIdOptions) || config.twilio.callerIdOptions.includes(owner)) return;
  return (event) => {
    if (event.to !== owner) return;
    // Start after the dial path has returned. Never wait, retry, or log the payload.
    setImmediate(async () => {
      try {
        const result = await sendOutboundSms({
          enabled: true, to: owner, allowlist: [owner], body: handoffSmsBody(event),
          smsFrom: config.smsFrom, messagingServiceSid: config.messagingServiceSid,
          consentFile: config.smsConsentFile, allowlistFile: config.smsAllowlistFile,
          createClient: client,
        });
        log("handoff.sms", { status: result.ok ? "sent" : result.reason });
      } catch {
        log("handoff.sms", { status: "failed" });
      }
    });
  };
}
