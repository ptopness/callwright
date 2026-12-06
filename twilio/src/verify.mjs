#!/usr/bin/env node
// callwright-verify (npm run verify) — check everything a first call needs, without placing one.
// Prints pass/fail per check and never prints secrets.
//   --billing   also make one tiny paid OpenAI request (well under a cent) to
//               confirm the account has credit (an empty balance silently drops calls).
import { parseArgs } from "node:util";
import { config, missingEnv, CAPABILITIES } from "./config.mjs";
import { dialPolicy } from "./guard.mjs";
import { normalizeE164 } from "./sms-allowlist.mjs";

const { values: args } = parseArgs({ options: { billing: { type: "boolean", default: false } } });
const results = [];
const check = (name, ok, detail = "", { optional = false } = {}) => results.push({ name, ok, detail, optional });
const basic = (u, p) => "Basic " + Buffer.from(`${u}:${p}`).toString("base64");

async function main() {
  const missing = missingEnv();
  check(".env has required settings", missing.length === 0, missing.length ? `missing: ${missing.join(", ")}` : "");
  if (missing.length) return;

  const t = config.twilio;
  const base = `https://api.twilio.com/2010-04-01/Accounts/${t.accountSid}`;

  // Twilio API key + number ownership (resolveFromNumber).
  let number = null;
  try {
    const r = await fetch(`${base}/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(t.phoneNumber)}`, { headers: { Authorization: basic(t.apiKey, t.apiSecret) } });
    check("Twilio API key works", r.ok, r.ok ? "" : `HTTP ${r.status}`);
    if (r.ok) number = (await r.json()).incoming_phone_numbers?.[0] || null;
  } catch (e) { check("Twilio API key works", false, e.message); }
  check("TWILIO_PHONE_NUMBER belongs to this account", Boolean(number), number ? "" : "not found on the account");
  if (number) {
    check("Number can do voice + SMS", Boolean(number.capabilities?.voice && number.capabilities?.sms));
    const voiceOk = number.voice_url === `https://${t.publicDomain}/twiml`;
    const smsOk = number.sms_url === `https://${t.publicDomain}/sms`;
    check("Incoming-call webhook points here", voiceOk, voiceOk ? "" : `currently ${number.voice_url || "(none)"} — set to https://${t.publicDomain}/twiml for inbound calls`);
    check("Incoming-SMS webhook points here", smsOk, smsOk ? "" : `currently ${number.sms_url || "(none)"} — set to https://${t.publicDomain}/sms for inbound texts`);
  }

  const smsFrom = normalizeE164(config.smsFrom);
  if (config.smsFrom && !smsFrom) check("TWILIO_SMS_FROM is E.164", false, "set it to an E.164 number, or unset it to keep the Messaging Service");
  else if (smsFrom) check("TWILIO_SMS_FROM is E.164", true, "outbound texts use From instead of the Messaging Service");
  const rawExtras = String(process.env.TWILIO_EXTRA_NUMBERS || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (rawExtras.length !== config.extraNumbers.length) check("TWILIO_EXTRA_NUMBERS are E.164", false, "every entry must be E.164");
  for (const extra of config.extraNumbers) {
    let found = null;
    try {
      const r = await fetch(`${base}/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(extra)}`, { headers: { Authorization: basic(t.apiKey, t.apiSecret) } });
      if (r.ok) found = (await r.json()).incoming_phone_numbers?.[0] || null;
      check("Extra number belongs to this account", Boolean(found), found ? "" : `${extra} was not found`);
    } catch (e) { check("Extra number belongs to this account", false, e.message); }
    if (found) {
      const voiceOk = found.voice_url === `https://${t.publicDomain}/twiml`;
      const smsOk = found.sms_url === `https://${t.publicDomain}/sms`;
      check("Extra number voice webhook points here", voiceOk, voiceOk ? "" : `currently ${found.voice_url || "(none)"} — set to https://${t.publicDomain}/twiml`);
      check("Extra number SMS webhook points here", smsOk, smsOk ? "" : `currently ${found.sms_url || "(none)"} — set to https://${t.publicDomain}/sms`);
    }
  }

  // Auth Token (Agent Connect needs it to verify Twilio's webhook signatures).
  try {
    const r = await fetch(`${base}.json`, { headers: { Authorization: basic(t.accountSid, t.authToken) } });
    const acct = r.ok ? await r.json() : null;
    check("Twilio Auth Token works", r.ok, r.ok ? "" : `HTTP ${r.status}`);
    if (acct) check("Twilio account is active and upgraded", acct.status === "active" && acct.type === "Full", `status=${acct.status}, type=${acct.type}`);
  } catch (e) { check("Twilio Auth Token works", false, e.message); }

  // OpenAI key + model access (verifyKey).
  try {
    const r = await fetch("https://api.openai.com/v1/models", { headers: { Authorization: `Bearer ${config.openaiKey}` } });
    check("OpenAI key works", r.ok, r.ok ? "" : `HTTP ${r.status}`);
    if (r.ok) {
      const ids = new Set((await r.json()).data.map((m) => m.id));
      check(`OpenAI key can use ${config.models.live}`, ids.has(config.models.live));
      check(`OpenAI key can use ${config.models.delegate}`, ids.has(config.models.delegate));
    }
  } catch (e) { check("OpenAI key works", false, e.message); }

  if (args.billing) {
    try {
      const r = await fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: { Authorization: `Bearer ${config.openaiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: config.models.analysis, input: "Reply with: ok", max_output_tokens: 16 }),
      });
      let detail = "";
      if (!r.ok) { const b = await r.text(); detail = /credit|quota|billing/i.test(b) ? "no credit on the OpenAI account — add a balance" : `HTTP ${r.status}`; }
      check("OpenAI account has credit (tiny paid request)", r.ok, detail);
    } catch (e) { check("OpenAI account has credit", false, e.message); }
  } else {
    check("OpenAI account has credit", true, "skipped — run with --billing to check (costs well under a cent)");
  }

  // Public URL reaches this server (only if it's running).
  try {
    const r = await fetch(`https://${t.publicDomain}/sms`, { method: "POST", body: "probe=1", headers: { "content-type": "application/x-www-form-urlencoded" } });
    check("Public URL reaches the Callwright server", r.status === 403, r.status === 403 ? "unsigned probe rejected, as expected" : `HTTP ${r.status} (is "npm start" and the tunnel running?)`);
  } catch (e) { check("Public URL reaches the Callwright server", false, `${e.message} (is "npm start" and the tunnel running?)`); }

  const p = dialPolicy();
  if (p.mode === "confirm") {
    check("Dial policy", true, `confirm — any number in ${p.countries.join(", ")} after the user confirms; cap ${p.maxPerHour}/hour, ${p.cooldownMin} min same-number cooldown`);
  } else {
    check("Dial policy (allowlist)", p.allowed.length > 0, p.allowed.length ? `${p.allowed.length} allowed number(s)` : "CALLWRIGHT_ALLOWED_NUMBERS is empty — outbound calls are disabled", { optional: true });
  }
  check("Principal name set (inbound greeting)", Boolean(config.principalName), config.principalName ? "" : "set CALLWRIGHT_PRINCIPAL_NAME or config.json principal.name; otherwise it says 'an AI assistant'", { optional: true });
}

await main();
for (const r of results) console.log(`${r.ok ? "✔" : r.optional ? "⚠" : "✘"} ${r.name}${r.detail ? `  — ${r.detail}` : ""}`);
console.log(`\nKnown limits: ${Object.entries(CAPABILITIES).filter(([, v]) => v === false).map(([k]) => k).join(", ")}; ${CAPABILITIES.concurrent_calls} call at a time.`);
process.exitCode = results.every((r) => r.ok || r.optional) ? 0 : 1;
