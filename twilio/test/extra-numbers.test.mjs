// A second Twilio number is answered on the same webhooks. Outbound calls
// stay on TWILIO_PHONE_NUMBER. No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { TACConfig } from "twilio-agent-connect";
import { applyServedNumbers, servedPhoneNumbers } from "../src/sms-allowlist.mjs";

const ENV_KEYS = [
  "TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_API_KEY", "TWILIO_API_SECRET",
  "TWILIO_PHONE_NUMBER", "TWILIO_PHONE_NUMBERS", "TWILIO_EXTRA_NUMBERS",
];

test("no extra numbers leaves the Agent Connect number list alone", () => {
  const env = { TWILIO_PHONE_NUMBER: "+15550009999" };
  assert.deepEqual(servedPhoneNumbers(env), { primary: "+15550009999", numbers: ["+15550009999"] });
  applyServedNumbers(env);
  assert.equal(env.TWILIO_PHONE_NUMBERS, undefined);
});

test("extra numbers are served inbound while outbound calls stay on the primary number", () => {
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  try {
    process.env.TWILIO_ACCOUNT_SID = "ACaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    process.env.TWILIO_AUTH_TOKEN = "test-auth-token-not-real";
    process.env.TWILIO_API_KEY = "SKaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    process.env.TWILIO_API_SECRET = "test-api-secret-not-real";
    process.env.TWILIO_PHONE_NUMBER = "+15550009999";
    delete process.env.TWILIO_PHONE_NUMBERS;
    process.env.TWILIO_EXTRA_NUMBERS = "+1 800 555 0199, +15550009999";
    const served = applyServedNumbers();
    assert.equal(served.primary, "+15550009999");
    assert.deepEqual(served.numbers, ["+15550009999", "+18005550199"]);
    const cfg = TACConfig.fromEnv();
    assert.equal(cfg.phoneNumber, "+15550009999");
    assert.ok(cfg.phoneNumbers.includes("+15550009999"));
    assert.ok(cfg.phoneNumbers.includes("+18005550199"));
    assert.equal(cfg.phoneNumbers[0], "+15550009999");
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});
