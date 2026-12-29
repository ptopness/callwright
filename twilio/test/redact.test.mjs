import test from "node:test";
import assert from "node:assert/strict";
import { HIDDEN as H, judgeNumbers, numbersIn, readNumbers } from "../src/redact.mjs";

// "me: ..." is the owner, "them: ..." the other person. All numbers are made up.
const call = (...lines) => lines.map((line, i) => {
  const [, who, text] = /^(me|them): (.*)$/.exec(line);
  return { key: i, mine: who === "me", at: i * 3000, text };
});

test("numbers are found as digits, words and letters with digits", () => {
  const values = (text) => numbersIn(text).map(n => n.value);
  assert.deepEqual(values("It's 447 19, 02"), ["4471902"]);
  assert.deepEqual(values("four four seven one nine oh two"), ["4471902"]);
  assert.deepEqual(values("forty two, double five"), ["4255"]);
  assert.deepEqual(values("D 7 0 9 or 7XK2P94"), ["D709", "7XK2P94"]);
  // These words can be numbers, so the model decides. "Oh, hi" is not a zero, but a line with only "oh" can be.
  assert.deepEqual(values("I'm the one, just this second"), ["1", "2"]);
  assert.deepEqual(values("one hundred twenty three, or one hundred and six. Two thousand nineteen. Six hundred and counting"), ["123", "106", "2019", "600"]);
  assert.deepEqual(values("one thousand two hundred thirty four. Twenty five hundred. Two million three thousand and five. 25 thousand. One two hundred"),
    ["1234", "2500", "2003005", "25000", "1200"]);
  assert.deepEqual([values("O O"), values("o o seven"), values("nineteen eighty seven")], [["00"], ["007"], ["1987"]]);
  assert.deepEqual([values("double oh"), values("triple oh seven"), values("a B")], [["00"], ["0007"], []]);
  assert.deepEqual([values("Oh, hi"), values("Oh."), values("oh oh")], [[], ["0"], ["00"]]);
});

test("no digit of a call reaches the model's text", () => {
  const { masked } = readNumbers(call("them: Your number?", "me: It's D7093321, nineteen eighty seven, $31,450", "them: 5:30 on the 5th, ٣٤"));
  assert.doesNotMatch(masked.replace(/N\d/g, "N"), /\p{Nd}|nineteen|eighty|seven/u);
  assert.match(readNumbers(call("me: 7xk2p94é on the 5th at 10am")).masked, /\[N1: #AA#A##A\] on the \[N2: ##?th\] at \[N3: ##am\]/);
  assert.match(masked, /^Other: Your number\?\nUser: It's \[N1: A#######, .*\$.*\nOther: \[/s);
});

test("until the model decides, every owner number is hidden, even an ordinary one", () => {
  assert.deepEqual(readNumbers(call("them: How many?", "me: About 25000", "them: Your case is 7712")).texts,
    ["How many?", `About ${H}`, "Your case is 7712"]);
});

test("undecided repeats of the owner's number are hidden, however they are split", () => {
  assert.deepEqual(readNumbers(call("me: 447 1", "them: okay", "me: 902", "them: 4471 902 or 4471903")).texts, [H, "okay", H, `${H} or ${H}`]);
  for (const [mine, theirs] of [["24", "24"], ["4471902", "447902"], ["4471902", "44719902"], ["\u0667\u0663\u0661", "\u0667\u0663\u0661"], ["\u0667\u0663\u0661", "731"], ["one hundred and six", "106"], ["1", "one"]])
    assert.deepEqual(readNumbers(call("me: " + mine.trim(), "them: " + theirs)).texts, [H, H], theirs);
  assert.deepEqual(readNumbers(call("me: 4471902", "them: 555-010-8842, in 5 days")).texts, [H, "555-010-8842, in 5 days"]);
  // The other side said it first, so it is theirs.
  assert.deepEqual(readNumbers(call("them: Case 77120934", "me: 77120934")).texts, ["Case 77120934", H]);
  // An echo that was cleared before the owner's own line arrived is hidden again.
  assert.deepEqual(readNumbers(call("me: 4471902", "them: 4471902"), new Map([["1:0", true]])).texts, [H, H]);
  // The phones picked up each other's sound.
  assert.deepEqual(readNumbers([{ key: 1, mine: false, at: 0, text: "4471902" }, { key: 2, mine: true, at: 200, text: "4471902" }]).texts, [H, H]);
});

test("decisions apply per number and the model is told what matches", () => {
  const entries = call("me: 4471902 and 90210", "them: 4471902");
  const { texts, masked, undecided } = readNumbers(entries, new Map([["0:0", false], ["0:1", true]]));
  assert.deepEqual(texts, [`${H} and 90210`, H]);
  assert.deepEqual(undecided.map(n => n.key), ["1:0"]);
  assert.match(masked, /\[N1: #######, matches N3\] and \[N2: #####\]\nOther: \[N3: #######, matches N1\]/);
});

test("the request carries no digits, and an incomplete answer is refused", async () => {
  let sent;
  const reply = (numbers) => async (url, { body }) => {
    sent = JSON.parse(body);
    return { ok: true, json: async () => ({ output_text: JSON.stringify({ numbers }) }) };
  };
  const entries = call("them: Member number?", "me: 4471902, ZIP 90210", "me: 731");
  const decided = await judgeNumbers(entries, { apiKey: "test", fetchImpl: reply([
    { id: "N1", credential: false, source: "User" }, { id: "N1", credential: true, source: "User" },
    { id: "N2", credential: true, source: "Other" }, { id: "N9", credential: false, source: "User" },
    { id: "N3", credential: true, source: "User" },
  ]) });
  assert.deepEqual([...decided], [["1:0", false], ["1:1", true], ["2:0", false]]);
  assert.deepEqual(readNumbers(entries, decided).texts, ["Member number?", `${H}, ZIP 90210`, H]);
  assert.equal(sent.store, false);
  assert.doesNotMatch(JSON.stringify(sent), /4471902|90210|731/);
  await assert.rejects(judgeNumbers(entries, { apiKey: "test", fetchImpl: reply([{ id: "N1", credential: false, source: "User" }]) }), /left numbers out/);
  await assert.rejects(judgeNumbers(entries, { apiKey: "test", fetchImpl: async () => ({ ok: false, status: 500 }) }), /HTTP 500/);
  await assert.rejects(judgeNumbers(entries, { apiKey: "", fetchImpl: reply([]) }), /No API key/);
  assert.equal((await judgeNumbers(call("me: Hello"), { apiKey: "" })).size, 0);
});
