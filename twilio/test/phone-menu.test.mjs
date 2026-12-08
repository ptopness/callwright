import { test } from "node:test";
import assert from "node:assert/strict";
import { findMenuDigit, findPromptDigit, queuedKeypadTones } from "../src/phone-menu.mjs";

test("recognizes an exact menu option in either announcement order", () => {
  assert.equal(findMenuDigit("For office hours, press two. For billing, press 3. Please make your selection.", "office hours"), "2");
  assert.equal(findMenuDigit("Press pound for office hours, or press 2 for billing. Select an option.", "office hours"), "#");
  assert.equal(findMenuDigit("Press star to repeat menu. Press star to repeat menu.", "repeat menu"), "*");
  assert.equal(findMenuDigit("Press 3 for a DTMF echo test. Enter your selection now.", "DTMF echo test"), "3");
  assert.equal(findMenuDigit("For lost or stolen cards, press one. Please select an option.", "lost or stolen cards"), "1");
  assert.equal(findMenuDigit("Press 1 for lost or stolen cards. Please select an option.", "lost or stolen cards"), "1");
});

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

test("ignores unrelated, qualified, negated and ambiguous choices", () => {
  for (const menu of [
    "For existing customers, press one. For new customers, press two.",
    "Press 2 for office hours and emergency dispatch.",
    "Do not press 2 for office hours.",
    "Do not press 1 for billing or press 2 for office hours.",
    "Press 2 for office hours for existing customers.",
    "For office hours, press two or press three.",
    "Press 2 for office hours or for emergency dispatch.",
    "Press 2 for office hours",
    "For office hours, press two and then three.",
    "Press 1 for office hours. Press 2 for office hours.",
  ]) assert.equal(findMenuDigit(`${menu} Please make your selection.`, "office hours"), null, menu);
  assert.equal(findMenuDigit("Press 2 for office hours.", "office hours"), null);
  assert.equal(findMenuDigit("Press 2 for office hours. Please make your", "office hours"), null);
  assert.equal(findMenuDigit("Press 2 for office hours. This is for emergencies only. Please make your selection.", "office hours"), null);
  assert.equal(findMenuDigit("Press 2 for office hours. Do not press 2. Press 2 for office hours.", "office hours"), null);
  assert.equal(findMenuDigit("This option is for emergencies only. Press 2 for office hours. Please select an option.", "office hours"), null);
  assert.equal(findMenuDigit("If you have an active service ticket. Press 2 for office hours. Please select an option.", "office hours"), null);
  assert.equal(findMenuDigit("Press 1 for office hours.", undefined), null);
});

test("Fireline's repeated greeting and extension notice do not block its approved menu option", () => {
  const intro = "Thank you for calling Encore Fire Protection. We appreciate your patience. Our team is currently assisting other customers, but your call is important to us. Please listen closely as our menu options have changed.";
  const notice = "If you know your party's extension, you may dial it at any time.";
  const options = "For existing customers, press one. For new customers, press two";
  const menu = `${intro} ${notice} ${options} ${intro} ${notice} ${options}.`;
  assert.equal(findMenuDigit(menu, "existing customers"), "1");
  assert.equal(findMenuDigit(menu, "office hours"), null);
  assert.equal(findMenuDigit(`${menu} This option is for emergencies only.`, "existing customers"), null);
  assert.equal(findMenuDigit(menu.replaceAll(notice, "If you know your party's extension, this option is for emergencies only."), "existing customers"), null);
  const conflict = "For office hours, press one and then three. For office hours, press two.";
  assert.equal(findMenuDigit(`${conflict} ${conflict}`, "office hours"), null);
});

test("an explicit transfer starts a new menu without relaxing restrictions in that menu", () => {
  const menu = "For office hours, press two. Please make your selection.";
  assert.equal(findMenuDigit(`I cannot help with that. Let me transfer you. ${menu}`, "office hours"), "2");
  assert.equal(findMenuDigit(`I cannot help with that. ${menu}`, "office hours"), null);
  assert.equal(findMenuDigit(`Let me transfer you. Emergency calls only. ${menu}`, "office hours"), null);
});
