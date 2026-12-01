// Talk-over metric, from real call transcripts (2026-11-30). Pure.
import { test } from "node:test";
import assert from "node:assert/strict";
import { countTalkOver } from "../src/overlap.mjs";

const u = (text) => ({ role: "user", text });
const a = (text) => ({ role: "assistant", text });

test("13 Coins: three talk-overs (a split greeting counts once)", () => {
  const t = [
    u(" Thank you for calling Thirteen Coins in Bellevue, how can I"), a(" Hi,"), u(" help"), a(" I'm"), u(" you"),
    a(" an AI assistant with a quick question about your restaurant. Is there a wait for a table for two right now?"),
    u(" Uh there is no wait time right now. They can go ahead and come on"), a(" That's great,"), u(" in"),
    a(" thank you. Do you happen to take names on a wait list by phone, or is it walk-ins only?"),
    u(" Uh walk-ins"), a(" Perfect, that's"), u(" only"),
    a(" all I needed to know. Thank you so much. Have a great day."),
    u(" Alright ha"), a(" Bye."), u(" Have a great"), a(" You too. Bye"),
  ];
  const r = countTalkOver(t);
  assert.equal(r.count, 3);
  assert.match(r.examples[0], /how can I \| Hi, \| help/);
  assert.equal(r.agentTurns, 9);
});

test("Hyatt and Theodore: one each; a clean call: zero", () => {
  assert.equal(countTalkOver([u(" Uh, no, I'm not"), a(" Okay."), u(" sure"), a(" Uh, and what are your current fitness center hours?")]).count, 1);
  assert.equal(countTalkOver([u(" Twenty four"), a(" That's all"), u(" hours"), a(" I needed. Thank you so much.")]).count, 1);
  assert.equal(countTalkOver([u(" Thank you for calling, how can I help you?"), a(" Hi! Quick question."), u(" Sure."), a(" Thanks.")]).count, 0);
  assert.equal(countTalkOver([]).count, 0);
});

test("a new sentence after an unpunctuated fragment isn't a talk-over", () => {
  // "Uh walk-ins" follows the agent's question: a new turn, starts upper-case.
  assert.equal(countTalkOver([u(" Yes"), a(" Great. Do you take names?"), u(" Uh walk-ins")]).count, 0);
});
