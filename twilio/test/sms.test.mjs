import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Fastify from "fastify";
import formbody from "@fastify/formbody";
import twilio from "twilio";
import { registerSmsRoute, SMS_PATH } from "../src/sms.mjs";

const AUTH = "test-auth-token-not-real";
const DOMAIN = "spike.example.test";
const URL = `https://${DOMAIN}${SMS_PATH}`;

// Beside the SMS dir, not inside it, so readdir of stored texts stays exact.
function consentFileFor(dir) {
  return path.join(path.dirname(dir), `${path.basename(dir)}-sms-consent.json`);
}

function cleanup(dir) {
  rmSync(consentFileFor(dir), { force: true });
  rmSync(dir, { recursive: true, force: true });
}

async function makeApp(dir) {
  const app = Fastify();
  await app.register(formbody);
  registerSmsRoute(app, { authToken: AUTH, publicDomain: DOMAIN, dir, consentFile: consentFileFor(dir) });
  await app.ready();
  return app;
}

const params = { MessageSid: "SMtest123", From: "+15550001111", To: "+15550002222", Body: "Your code is 123456", NumMedia: "0" };
const form = new URLSearchParams(params).toString();

test("unsigned SMS webhook is rejected and nothing is stored", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sms-"));
  const app = await makeApp(dir);
  const res = await app.inject({ method: "POST", url: SMS_PATH, payload: form, headers: { "content-type": "application/x-www-form-urlencoded" } });
  assert.equal(res.statusCode, 403);
  assert.deepEqual(readdirSync(dir), []);
  await app.close(); cleanup(dir);
});

test("signed SMS webhook is stored and answered with empty TwiML", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sms-"));
  const app = await makeApp(dir);
  const signature = twilio.getExpectedTwilioSignature(AUTH, URL, params);
  const res = await app.inject({
    method: "POST", url: SMS_PATH, payload: form,
    headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signature },
  });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /<Response><\/Response>/);       // no reply text
  const files = readdirSync(dir);
  assert.equal(files.length, 1);
  const saved = JSON.parse(readFileSync(path.join(dir, files[0]), "utf8"));
  assert.equal(saved.body, "Your code is 123456");
  assert.equal(saved.messageSid, "SMtest123");
  await app.close(); cleanup(dir);
});

test("onStored fires exactly once per valid text, never for rejected ones", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sms-"));
  const stored = [];
  const app = Fastify();
  await app.register(formbody);
  registerSmsRoute(app, { authToken: AUTH, publicDomain: DOMAIN, dir, consentFile: consentFileFor(dir), findRelated: () => null, onStored: (r) => stored.push(r) });
  await app.ready();
  const headers = { "content-type": "application/x-www-form-urlencoded" };
  await app.inject({ method: "POST", url: SMS_PATH, payload: form, headers });   // unsigned
  assert.equal(stored.length, 0);
  const signature = twilio.getExpectedTwilioSignature(AUTH, URL, params);
  await app.inject({ method: "POST", url: SMS_PATH, payload: form, headers: { ...headers, "x-twilio-signature": signature } });
  assert.equal(stored.length, 1);
  assert.equal(stored[0].body, "Your code is 123456");
  // A throwing hook doesn't break the Twilio reply.
  const app2 = Fastify();
  await app2.register(formbody);
  registerSmsRoute(app2, { authToken: AUTH, publicDomain: DOMAIN, dir, consentFile: consentFileFor(dir), findRelated: () => null, onStored: () => { throw new Error("boom"); } });
  await app2.ready();
  const res = await app2.inject({ method: "POST", url: SMS_PATH, payload: form, headers: { ...headers, "x-twilio-signature": signature } });
  assert.equal(res.statusCode, 200);
  await app.close(); await app2.close(); cleanup(dir);
});

test("a signature for different content is rejected", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sms-"));
  const app = await makeApp(dir);
  const signature = twilio.getExpectedTwilioSignature(AUTH, URL, { ...params, Body: "something else" });
  const res = await app.inject({
    method: "POST", url: SMS_PATH, payload: form,
    headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signature },
  });
  assert.equal(res.statusCode, 403);
  await app.close(); cleanup(dir);
});
