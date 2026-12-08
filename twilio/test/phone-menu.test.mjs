import { test } from "node:test";
import assert from "node:assert/strict";
import { findMenuDigit } from "../src/phone-menu.mjs";

test("recognizes an exact menu option in either announcement order", () => {
  assert.equal(findMenuDigit("For office hours, press two. For billing, press 3. Please make your selection.", "office hours"), "2");
  assert.equal(findMenuDigit("Press pound for office hours, or press 2 for billing. Select an option.", "office hours"), "#");
  assert.equal(findMenuDigit("Press star to repeat menu. Press star to repeat menu.", "repeat menu"), "*");
  assert.equal(findMenuDigit("Press 3 for a DTMF echo test. Enter your selection now.", "DTMF echo test"), "3");
  assert.equal(findMenuDigit("For lost or stolen cards, press one. Please select an option.", "lost or stolen cards"), "1");
  assert.equal(findMenuDigit("Press 1 for lost or stolen cards. Please select an option.", "lost or stolen cards"), "1");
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
