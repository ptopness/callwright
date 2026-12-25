import { test } from "node:test";
import assert from "node:assert/strict";
import { createHangupWatcher, isGoodbye, isSubstantive } from "../src/hangup.mjs";

test("goodbye detection", () => {
  assert.ok(isGoodbye("Thank you so much! Have a great day."));
  assert.ok(isGoodbye("Bye."));
  assert.ok(!isGoodbye("I'm calling to check whether you're open this Sunday."));
});

test("pleasantries are not substantive; new info is", () => {
  assert.ok(!isSubstantive("Yep"));
  assert.ok(!isSubstantive(". Bye-bye"));
  assert.ok(!isSubstantive("You too, take care!"));
  assert.ok(isSubstantive("Wait, actually we close early on Sunday"));
});

// Replays attempt 4's ending: agent goodbye, callee "Yep", agent "Bye.", callee "Bye-bye".
test("hangs up after silence following the agent's goodbye, despite callee bye-bye", () => {
  const w = createHangupWatcher({ silenceMs: 5000 });
  w.onAgentAudio(0); w.onAgentText("Great, got it. Thank you so much! Have a great day.", 0);
  w.onUserText("Yep", 1500);
  w.onAgentAudio(2000); w.onAgentText("Bye.", 2000);
  w.onUserText(". Bye-bye", 3000);
  assert.equal(w.shouldHangUp(7000), false);   // only 4 s of silence
  assert.equal(w.shouldHangUp(8000), true);    // 5 s after the callee's bye-bye
  assert.equal(w.shouldHangUp(9000), false);   // fires once
});

test("a substantive reply after the goodbye cancels the hang-up", () => {
  const w = createHangupWatcher({ silenceMs: 5000 });
  w.onAgentAudio(0); w.onAgentText("Thanks, have a great day.", 0);
  w.onUserText("Oh wait, one more thing about parking", 1000);
  assert.equal(w.shouldHangUp(20000), false);
});

test("never hangs up on silence alone (holds are safe)", () => {
  const w = createHangupWatcher({ silenceMs: 5000 });
  w.onUserText("Please hold", 0);
  w.onAgentAudio(500); w.onAgentText("Of course, thank you.", 500);
  assert.equal(w.shouldHangUp(600000), false);
});

test("take care of something is not a goodbye, even when it arrives in pieces", () => {
  assert.ok(!isGoodbye("I can take care of that for you."));
  assert.ok(!isGoodbye("I'll take care  of\nthat for you."));
  assert.ok(isGoodbye("Take care of yourself."));
  assert.ok(isGoodbye("Thanks, take care!"));
  assert.ok(!isGoodbye("Have a great day. Actually, what time do you close?"));
  const w = createHangupWatcher({ silenceMs: 5000 });
  w.onAgentAudio(0);
  w.onAgentText("Sure, I'll take care", 0);
  w.onAgentText(" of that. One moment.", 200);
  assert.equal(w.shouldHangUp(20000), false);
});
