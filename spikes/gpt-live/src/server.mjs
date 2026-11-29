// GPT-Live + Twilio spike server (issue #2). Not production code.
//
//   npm start                     # inbound calls + inbound SMS + MCP at POST /mcp
//   node src/server.mjs --call jobs/01-simple-inquiry.json --to +1555...   # also place one call
//
// See README.md for setup and docs/gpt-live-spike-findings.md for results.
import path from "node:path";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { config, missingEnv } from "./config.mjs";
import { createGptLiveProvider } from "./provider.mjs";
import { registerSmsRoute } from "./sms.mjs";
import { registerMcpRoute, toOutcome } from "./mcp.mjs";
import { createWebhookSender, callEvent, smsEvent } from "./webhook.mjs";
import { assertDialAllowed } from "./guard.mjs";
import { SMS_DIR, listCalls } from "./store.mjs";

const missing = missingEnv();
if (missing.length) {
  console.error(`Missing in .env: ${missing.join(", ")}. Run "npm run verify" and see README.md.`);
  process.exit(2);
}

const logEvt = (evt, data) => console.log(`[spike] ${evt}`, JSON.stringify(data));
const webhook = createWebhookSender(config.webhook, { log: logEvt });
if (config.webhook.problem) console.log(`[spike] webhooks OFF: ${config.webhook.problem}`);

const provider = await createGptLiveProvider(config, {
  onCallFinished: (record) => {
    const ev = callEvent(record, { outcome: (r) => toOutcome(r, { smsReadEnabled: config.smsReadEnabled }) });
    if (ev) void webhook.emit(...ev);
  },
});

const smsUrl = registerSmsRoute(provider.fastify, {
  authToken: config.twilio.authToken,
  publicDomain: config.twilio.publicDomain,
  dir: SMS_DIR,
  callbackWindowDays: config.callbackWindowDays,
  log: logEvt,
  onStored: (s) => void webhook.emit("sms.received", smsEvent(s, { includeBody: config.smsReadEnabled })),
});
registerMcpRoute(provider.fastify, { provider, config });
// Liveness for Fly's health check. Reveals nothing beyond "up".
provider.fastify.get("/health", async () => ({ ok: true }));

await provider.start();
const d = config.twilio.publicDomain;
console.log(`[spike] listening on :${config.port}`);
console.log(`[spike]   voice webhook  https://${d}/twiml`);
console.log(`[spike]   SMS webhook    ${smsUrl}`);
const mcpClients = [...new Set(Object.values(config.mcpTokens))];
console.log(`[spike]   MCP endpoint   ${mcpClients.length ? `https://${d}/mcp  (token clients: ${mcpClients.join(", ")})` : `http://localhost:${config.port}/mcp  (local only; set SPIKE_MCP_TOKENS for remote)`}`);
if (webhook.enabled) console.log(`[spike]   webhooks       ${config.webhook.urls.map((u) => new URL(u).host).join(", ")}`);
if (!config.principalName) console.log("[spike]   note: no principal name set (SPIKE_PRINCIPAL_NAME or config.json); inbound agent says 'an AI assistant'");

// ---- optional one-off outbound call from the command line ----------------
const { values: args } = parseArgs({
  options: { call: { type: "string" }, to: { type: "string" }, lang: { type: "string", default: "en" } },
});
if (args.call) {
  assertDialAllowed(args.to, { history: listCalls({ limit: 200, direction: "outbound" }).map((r) => ({ to: r.to, startedAt: r.startedAt })) });
  const job = JSON.parse(readFileSync(path.resolve(args.call), "utf8"));
  const { call_id } = await provider.placeCall({ job, lang: args.lang, dialTo: args.to });
  console.log(`[spike] placed ${call_id}`);
}
