import { test } from "node:test";
import assert from "node:assert/strict";
import { findMenuDigit } from "../src/phone-menu.mjs";

test("recognizes an exact menu option in either announcement order", () => {
  assert.equal(findMenuDigit("For office hours, press two. For billing, press 3.", "office hours"), "2");
  assert.equal(findMenuDigit("Press pound for office hours, or press 2 for billing.", "office hours"), "#");
  assert.equal(findMenuDigit("Press star to repeat menu.", "repeat menu"), "*");
  assert.equal(findMenuDigit("Press 3 for a DTMF echo test.", "DTMF echo test"), "3");
  assert.equal(findMenuDigit("For lost or stolen cards, press one.", "lost or stolen cards"), "1");
  assert.equal(findMenuDigit("Press 1 for lost or stolen cards.", "lost or stolen cards"), "1");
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
  ]) assert.equal(findMenuDigit(menu, "office hours"), null, menu);
  assert.equal(findMenuDigit("Press 1 for office hours.", undefined), null);
});
