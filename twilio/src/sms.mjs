// Inbound SMS: a text to this number lands here and is stored. The reply is
// empty TwiML (Twilio's own STOP handling still applies at the carrier).
// A whole-message STOP / START is recorded so outbound sends can honor it.
//
// Security: every request must carry a valid X-Twilio-Signature for the
// public URL, computed with the account Auth Token. The signature is not tied
// to one phone number, so a text to the toll-free number is stored the same
// way as a text to TWILIO_PHONE_NUMBER. Anything else gets 403.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import twilio from "twilio";
import { applySmsConsent, classifySmsKeyword, recordInboundForReply } from "./outbound-sms.mjs";
import { findRecentOutboundTo, maskNumber } from "./store.mjs";

export const SMS_PATH = "/sms";

// The first time a MessageSid is stored fixes its receivedAt. A Twilio retry
// must keep that time so an older START cannot undo a newer STOP.
function priorReceipt(dir, messageSid) {
  if (!messageSid) return null;
  let names = [];
  try { names = readdirSync(dir); } catch { return null; }
  const name = names.find((n) => n.endsWith(`_${messageSid}.json`));
  if (!name) return null;
  try { return JSON.parse(readFileSync(path.join(dir, name), "utf8")).receivedAt || null; } catch { return null; }
}

// A text from a number we called within `callbackWindowDays` is linked to that
// call (relatedCallId), like an inbound callback. `findRelated` is injectable for tests.
// `onStored(record)` runs after a valid text is saved (e.g. the webhook push); errors are ignored.
export function registerSmsRoute(fastify, { authToken, publicDomain, dir, callbackWindowDays = 14, findRelated = findRecentOutboundTo, log = () => {}, onStored = null, consentFile } = {}) {
  const publicUrl = `https://${publicDomain}${SMS_PATH}`;

  fastify.post(SMS_PATH, async (req, reply) => {
    const signature = req.headers["x-twilio-signature"];
    const params = req.body && typeof req.body === "object" ? req.body : {};
    const valid = typeof signature === "string" && twilio.validateRequest(authToken, signature, publicUrl, params);
    if (!valid) {
      log("sms.rejected", { reason: "bad or missing Twilio signature" });
      return reply.code(403).type("text/plain").send("Forbidden");
    }

    const numMedia = Number(params.NumMedia || 0);
    const record = {
      receivedAt: new Date().toISOString(),
      messageSid: params.MessageSid || params.SmsSid || null,
      from: params.From || null,
      to: params.To || null,
      body: params.Body ?? "",
      numMedia,
      media: Array.from({ length: numMedia }, (_, i) => ({
        url: params[`MediaUrl${i}`] || null,
        contentType: params[`MediaContentType${i}`] || null,
      })),
      relatedCallId: null,
    };
    try { record.relatedCallId = findRelated(record.from, { days: callbackWindowDays })?.callSid || null; } catch { /* store unreadable: leave unlinked */ }
    mkdirSync(dir, { recursive: true });
    const priorAt = priorReceipt(dir, record.messageSid);
    if (priorAt) record.receivedAt = priorAt;
    const keyword = classifySmsKeyword(record.body);
    if (!priorAt) {
      const file = path.join(dir, `${record.receivedAt.replace(/[:.]/g, "-")}_${record.messageSid || "nosid"}.json`);
      writeFileSync(file, JSON.stringify(record, null, 2));
      log("sms.received", { messageSid: record.messageSid, chars: record.body.length, numMedia, relatedCallId: record.relatedCallId || undefined });
      if (onStored) { try { onStored(record); } catch { /* never affect the Twilio reply */ } }
    }
    const receivedAt = new Date(record.receivedAt);
    if (record.from && keyword?.kind !== "stop") {
      try {
        recordInboundForReply(record.from, { file: consentFile, now: receivedAt, messageSid: record.messageSid, body: record.body, to: record.to });
      } catch {
        log("sms.reply_window_failed", { from: maskNumber(record.from) });
        return reply.code(500).type("text/plain").send("Inbound not recorded");
      }
    }
    if (keyword && record.from) {
      try {
        applySmsConsent(record.from, keyword, { file: consentFile, messageSid: record.messageSid, now: receivedAt });
        record.consent = keyword.kind;
        log("sms.consent", { keyword: keyword.kind, from: maskNumber(record.from) });
      } catch {
        log("sms.consent_failed", { keyword: keyword.kind, from: maskNumber(record.from) });
        return reply.code(500).type("text/plain").send("Consent not recorded");
      }
    }

    // Empty TwiML: acknowledge without sending a reply text.
    return reply.code(200).type("text/xml").send("<?xml version=\"1.0\" encoding=\"UTF-8\"?><Response></Response>");
  });

  return publicUrl;
}
