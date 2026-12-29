#!/usr/bin/env node
// Callwright server: GPT-Live + Twilio (the default provider).
//
//   callwright                    # inbound calls + inbound SMS + MCP at POST /mcp
//   callwright --call twilio/jobs/01-simple-inquiry.json --to +1555...   # also place one call
//
// Setup: twilio/README.md. Test history: docs/gpt-live-spike-findings.md.
import path from "node:path";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { config, missingEnv } from "./config.mjs";
import { createGptLiveProvider } from "./provider.mjs";
import { registerSmsRoute } from "./sms.mjs";
import { registerMcpRoute, toOutcome } from "./mcp.mjs";
import { notifyCallFinished } from "./outbound-sms.mjs";
import { createWebhookSender, callEvent, smsEvent } from "./webhook.mjs";
import { createTextCheck } from "./text-check.mjs";
import { assertDialAllowed } from "./guard.mjs";
import { SMS_DIR, dialHistory } from "./store.mjs";
import { registerLiveCallRoute } from "./live-call.mjs";

const missing = missingEnv();
if (missing.length) {
  console.error(`Missing in .env: ${missing.join(", ")}. Run "callwright-verify" (or "npm run verify" in a clone); setup is in twilio/README.md.`);
  process.exit(2);
}

const logEvt = (evt, data) => console.log(`[callwright] ${evt}`, JSON.stringify(data));
const webhook = createWebhookSender(config.webhook, { log: logEvt });
const handoffWebhook = createWebhookSender(config.handoffWebhook, { log: logEvt });
if (config.webhook.problem) console.log(`[callwright] webhooks OFF: ${config.webhook.problem}`);
const checkText = createTextCheck(config.textCheck, { log: logEvt, ownerNumber: config.handoffTarget, findLive: (n) => provider.liveOutboundTo(n) });
if (config.textCheck.problem) console.log(`[callwright] text check OFF: ${config.textCheck.problem}`);

const provider = await createGptLiveProvider(config, {
  onInboundMessage: handoffWebhook.enabled ? (event) => handoffWebhook.emit("call.inbound.message_taking", event) : null,
  onHandoffResult: handoffWebhook.enabled ? (event) => { void handoffWebhook.emit("call.handoff.completed", event); } : null,
  onCallFinished: (record) => {
    const ev = callEvent(record, { outcome: (r) => toOutcome(r, { smsReadEnabled: config.smsReadEnabled }) });
    if (ev) void webhook.emit(...ev);
    void notifyCallFinished(record, {
      enabled: config.outboundSms,
      messagingServiceSid: config.messagingServiceSid,
      smsFrom: config.smsFrom,
      allowlist: config.smsAllowlist,
      replyWindowHours: config.smsReplyWindowHours,
      policy: config.smsPolicy,
      countries: config.smsCountries,
      log: logEvt,
    });
  },
});

const smsUrl = registerSmsRoute(provider.fastify, {
  authToken: config.twilio.authToken,
  publicDomain: config.twilio.publicDomain,
  dir: SMS_DIR,
  callbackWindowDays: config.callbackWindowDays,
  log: logEvt,
  onStored: (s) => {
    void webhook.emit("sms.received", smsEvent(s, { includeBody: config.smsReadEnabled }));
    void checkText?.(s);
  },
});
registerMcpRoute(provider.fastify, { provider, config });
// Liveness for Fly's health check. The git SHA is the only extra field.
provider.fastify.get("/health", async () => ({ ok: true, sha: process.env.GIT_SHA || null }));
registerLiveCallRoute(provider.fastify, provider);

await provider.start();
const d = config.twilio.publicDomain;
console.log(`[callwright] listening on :${config.port}`);
console.log(`[callwright]   voice webhook  https://${d}/twiml`);
console.log(`[callwright]   SMS webhook    ${smsUrl}`);
const mcpClients = [...new Set(Object.values(config.mcpTokens))];
console.log(`[callwright]   MCP endpoint   ${mcpClients.length ? `https://${d}/mcp  (token clients: ${mcpClients.join(", ")})` : `http://localhost:${config.port}/mcp  (local only; set CALLWRIGHT_MCP_TOKENS for remote)`}`);
if (webhook.enabled) console.log(`[callwright]   webhooks       ${config.webhook.urls.map((u) => new URL(u).host).join(", ")}`);
if (!config.principalName) console.log("[callwright]   note: no principal name set (CALLWRIGHT_PRINCIPAL_NAME or config.json); inbound greeting omits the name");

// ---- optional one-off outbound call from the command line ----------------
const { values: args } = parseArgs({
  options: { call: { type: "string" }, to: { type: "string" }, lang: { type: "string", default: "en" } },
});
if (args.call) {
  assertDialAllowed(args.to, { history: dialHistory() });
  const job = JSON.parse(readFileSync(path.resolve(args.call), "utf8"));
  const { call_id } = await provider.placeCall({ job, lang: args.lang, dialTo: args.to });
  console.log(`[callwright] placed ${call_id}`);
}
