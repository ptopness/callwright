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

// The business we dialed comes from the owner's own request, so numbers and
// ampersands are fine. Drop anything that could look like a link or a code.
function business(value) {
  if (typeof value !== "string") return "";
  const text = value.replace(/[^\p{L}\p{M}\p{N}&'’ -]+/gu, " ").replace(/\s+/g, " ").trim();
  return text.length <= 60 && !/\d{4}/.test(text) ? text : "";
}

// One to three capitalized words, optionally with a title, that aren't the start
// of the next sentence ("This is Maria How can I help").
const NAME_WORD = String.raw`(?!(?:How|May (?:I|we)|Can|What|Who|Thanks?|Good|Hello|Hi|I|Speaking)(?![\p{L}\p{M}]))\p{Lu}[\p{L}\p{M}'’-]*`;
const NAME = String.raw`((?:(?:Dr|Mr|Ms|Mrs)\.? )?${NAME_WORD}(?: ${NAME_WORD}){0,2})`;
const INTRODUCTION = new RegExp(
  String.raw`\b(?:([Tt]his is)|[Mm]y name(?: is|['’]s)|I['’]m|I am|[Yy]ou['’]re speaking with) ${NAME}|(?<![\p{L}\p{M}'’-])${NAME} speaking\b`, "gu");

// How the person who picked up introduced themselves, such as "Maria" or
// "Front Desk", from the greeting that confirmed a live pickup. Unverified.
export function introducedAs(greeting, businessName) {
  if (typeof greeting !== "string") return "";
  const plain = (text) => String(text || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const names = [...greeting.matchAll(INTRODUCTION)].map(([, thisIs, introduced, speaking]) => {
    const name = label((introduced || speaking).replaceAll(".", ""));
    // "This is Grand Hyatt" names the business. "My name is Joe" at Joe's Pizza is a person.
    return thisIs && ` ${plain(businessName)} `.includes(` ${plain(name)} `) ? "" : name;
  }).filter(Boolean);
  return names.at(-1) || "";
}

// The one description of a ringing handoff, for incoming and outgoing calls.
export function ownerAlert({ to, source, call, screening }) {
  return {
    to, source, callerId: call?.callerId,
    label: call?.hybrid ? call.reachedPerson : screening?.name,
    reason: screening?.omitSmsReason ? undefined : screening?.reason,
    organization: call?.hybrid ? call.job?.business_name : source === "callback_rule" ? call?.callback?.businessName : screening?.organization,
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
  const organization = hybrid ? business(event.organization) : label(event.organization);
  const who = [...new Set([name, organization].filter(Boolean))].join(" at ");
  const reason = event.reason;
  const detail = event.source === "screened_caller" && typeof reason === "string" && reason.length <= 48 &&
    /^\p{L}[\p{L}\p{M}'’ -]*$/u.test(reason) ? reason : "";
  // Append the trusted footer before formatting. Caller content cannot suppress it.
  const format = (...parts) => formatOutboundSms(parts.filter(Boolean).join(" - ").replaceAll("’", "'") + ". " + SMS_STOP_LINE);
  return [format(base, who, detail), ...(hybrid && organization ? [format(base, organization)] : []), format(base, name, detail), format(base, who),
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
