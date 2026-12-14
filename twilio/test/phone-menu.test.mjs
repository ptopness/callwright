import { test } from "node:test";
import assert from "node:assert/strict";
import { findPromptDigit, queuedKeypadTones } from "../src/phone-menu.mjs";

test("an approved echo-test key is sent only after the complete exact prompt", () => {
  const prompt = "Press any key on your keypad and you will hear it played back";
  assert.equal(findPromptDigit(`You are now entering the DTMF echo test. ${prompt}.`, prompt, "1"), "1");
  assert.equal(findPromptDigit(prompt, prompt, "1"), null);
  assert.equal(findPromptDigit(`${prompt} for emergency dispatch.`, prompt, "1"), null);
  assert.equal(findPromptDigit(`Do not press a key. ${prompt}.`, prompt, "1"), null);
  assert.equal(findPromptDigit(`${prompt}.`, prompt, "123"), null);
  const echoLine = { waitForEchoLineEnd: true };
  assert.equal(findPromptDigit(`${prompt}. Press the star key to hear this menu again.`, prompt, "1", echoLine), null);
  assert.equal(findPromptDigit(`${prompt}. Press the star key to hear this menu again. Press the hash key to end the call`, prompt, "1", echoLine), "1");
});

test("counts queued keypad sends in both current and historical records", () => {
  assert.equal(queuedKeypadTones([
    { evt: "tool.press_digit", sent: false },
    { evt: "tool.press_digit", queued: true },
    { evt: "phone_menu.tone_queued" },
    { evt: "phone_menu.tone_failed" },
  ]), 2);
});
