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

test("a replay is recognized without any punctuation, and unseen words still break it", async () => {
  const { sameMenuReplay } = await import("../src/phone-menu.mjs");
  const pass = "thank you for calling the store for hours press 1 for staff press any other key ";
  const snapshot = pass + "thank you for calling the store for hours";
  assert.equal(sameMenuReplay(snapshot, snapshot + " press 1 for staff"), true);
  assert.equal(sameMenuReplay(snapshot, snapshot + " press 2 for staff"), false);
  assert.equal(sameMenuReplay(snapshot, snapshot + " are closed"), false);
  assert.equal(sameMenuReplay(pass, pass + "thank you"), false);
});

test("an option read twice does not count as the menu restarting", async () => {
  const { menuRestarted } = await import("../src/phone-menu.mjs");
  const staff = " to speak with our friendly store staff today please press any other key";
  assert.equal(menuRestarted("for hours press 1" + staff + staff, "press any other key"), false);
  assert.equal(menuRestarted("for hours press 1" + staff + " for hours press 1" + staff, "press any other key"), true);
});

test("a shared option prefix is not a menu restart", async () => {
  const { menuRestarted } = await import("../src/phone-menu.mjs");
  const staff = "To speak with one of our team members, press any other key";
  for (const stop of [". ", " "]) {
    const menu = "Thank you for calling the store" + stop + "For hours press 1" + stop + staff + stop;
    assert.equal(menuRestarted(menu, staff), false);
    assert.equal(menuRestarted(menu + "To speak with one of our", staff), false);
    assert.equal(menuRestarted(menu + "Thank you for", staff), false);
    assert.equal(menuRestarted(menu + "Thank you for calling the store" + stop + "For", staff), true);
  }
});
