import test from "node:test";
import assert from "node:assert/strict";
import { redactOwnerNumbers } from "../src/redact.mjs";

const H = "[number hidden]";
// "me: ..." is the owner, "them: ..." the other person. All numbers are made up.
const run = (lines, options) => redactOwnerNumbers(lines.map((line, i) => {
  const [, who, text] = /^(me|them): (.*)$/.exec(line);
  return { mine: who === "me", at: i * 3000, text };
}), options);
const last = (...lines) => run(lines).at(-1);

test("numbers the owner reads out are hidden in every spoken form", () => {
  const cases = [
    ["them: What's your member number?", "me: It's 4471902.", `It's ${H}.`],
    ["them: What's your member number?", "me: four four seven one nine oh two", H],
    ["them: What's your member number?", "me: Sure, 44 71 902", `Sure, ${H}`],
    ["them: Read me the code we texted you.", "me: 604 118", H],
    ["them: Read me the code we sent to your phone.", "me: It is 6 0 4 1 1 8. Thanks.", `It is ${H}. Thanks.`],
    ["them: And your driver's license?", "me: D7093321", H],
    ["them: And your driver's license?", "me: D as in David 7 0 9 3 3 2 1", H],
    ["them: Your social?", "me: 900-12-3456", H],
    ["them: The last four of your social?", "me: Uh, 1987.", `Uh, ${H}.`],
    ["them: Security code on the back?", "me: 731", H],
    ["them: How would you like to pay?", "me: 4000 1234 5678 9010", H],
    ["them: Go ahead.", "me: double four seven one nine zero", H],
    ["them: Your date of birth?", "me: March 5th, 1961", H],
    ["them: Your date of birth?", "me: march fifth nineteen sixty one", H],
    ["them: Your date of birth?", "me: 03/05/1961", H],
    ["them: Your date of birth?", "me: The fifth of March, 1961", `The ${H}`],
    ["them: Card number?", "me: 4000-1234-5678-9010, expires 04/29, CVV 731", `${H}, expires ${H}, CVV ${H}`],
    ["them: Account?", "me: It's 4 4 7 1, 9 0 2 and then 88", `It's ${H}`],
    ["them: Go ahead.", "me: one hundred 4471902", H],
    ["them: Can I help?", "me: 4471902 is my member number", `${H} is my member number`],
  ];
  for (const [ask, say, want] of cases) assert.equal(last(ask, say), want, say);
});

test("useful things the owner says stay", () => {
  const cases = [
    ["them: What's a good phone number?", "me: 555-010-4477"],
    ["them: Hello?", "me: You can call me at (555) 010-4477."],
    ["them: ZIP code?", "me: 90210"],
    ["them: How much do you want to borrow?", "me: About 25000"],
    ["them: What price did they quote?", "me: $31,450 plus 6.25%"],
    ["them: Go on.", "me: It has 12,500 miles and it's a 2019 Honda"],
    ["them: When?", "me: March 5th at 10:30, or 3/12"],
    ["them: When?", "me: Around ten thirty"],
    ["them: Where?", "me: 1200 Main Street, 90210"],
    ["them: Where?", "me: Springfield, IL 62701"],
    ["them: How can I help?", "me: My order number is 88120045"],
    ["them: How many?", "me: Two adults and three kids, for 2 nights"],
    ["them: Go on.", "me: Oh, one of them called twice in twenty twenty six"],
    ["them: Go on.", "me: I'd pay twenty five thousand for it"],
  ];
  for (const [ask, say] of cases) assert.equal(last(ask, say), say.slice(4), say);
});

test("a number read in pieces is hidden even when no piece is long", () => {
  assert.deepEqual(run(["them: Go ahead with that number.", "me: 447", "them: Okay.", "me: 190", "them: 190", "me: and 2"]),
    ["Go ahead with that number.", H, "Okay.", H, H, `and ${H}`]);
});

test("the other side's numbers stay, except the owner's repeated back", () => {
  assert.deepEqual(run([
    "them: Your member number?", "me: 4471902",
    "them: Okay, 4471902. And the license?", "me: D7093321",
    "them: D7093327, got it. The one ending in 3321.",
    "them: My direct line is 555 010",
    "them: 8842. Your confirmation number is 77120934.",
  ]), [
    "Your member number?", H, `Okay, ${H}. And the license?`, H,
    `${H}, got it. The one ending in ${H}.`,
    "My direct line is 555 010", "8842. Your confirmation number is 77120934.",
  ]);
  assert.equal(last("them: Your date of birth?", "me: March 5th, 1961", "them: 3/5/1961, thanks"), `${H}, thanks`);
});

test("an amount from the other side stays when it shares digits with a hidden number", () => {
  const amounts = "Your balance is $4,471 for 1902 miles";
  assert.equal(last("them: Your member number?", "me: 4471902", "them: " + amounts), amounts);
});

test("a number the other side gave stays when the owner reads it back", () => {
  assert.equal(last("them: Your case is 77120934.", "me: Okay, 77120934."), "Okay, 77120934.");
  assert.equal(last("them: Your case is 77120934.", "me: So 77120935?"), "So 77120935?");
  assert.equal(last("them: Your case is 77120934.", "me: 77120934", "them: 77120934, right."), "77120934, right.");
});

test("room echo under the other label does not expose the owner's number", () => {
  const texts = redactOwnerNumbers([
    { mine: false, at: 0, text: "Your member number?" },
    { mine: false, at: 2900, text: "4471902" },
    { mine: true, at: 3000, text: "4471902" },
  ]);
  assert.deepEqual(texts, ["Your member number?", H, H]);
});

test("an earlier price question does not expose a later code", () => {
  assert.equal(last("them: How much did you pay?", "me: A lot", "them: One moment while I send that.", "me: Got it", "me: It says 604118"), `It says ${H}`);
});

test("live text hides a number that is still being read out", () => {
  const live = { live: true };
  assert.deepEqual(run(["them: Go ahead.", "me: It's 44"], live), ["Go ahead.", `It's ${H}`]);
  assert.deepEqual(run(["them: Go ahead.", "me: 447", "them: 447"], live), ["Go ahead.", H, H]);
  assert.deepEqual(run(["them: Go ahead.", "me: A table for 4", "me: please"], live), ["Go ahead.", "A table for 4", "please"]);
  assert.deepEqual(run(["them: How many?", "me: 4"], live), ["How many?", "4"]);
});
