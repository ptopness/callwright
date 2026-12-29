import assert from "node:assert/strict";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import twilio from "twilio";
import { createCallbackHandoff, createHandoffRuleStore, registerHandoffRoutes } from "../src/handoff-callback.mjs";

const target = "+12025550111";
const caller = "+12025550112";
const primary = "+12025550113";
const tollFree = "+18665550114";
const callId = (n) => "CA" + String(n).padStart(32, "0");
const inbound = (n, from = caller, called = tollFree) => ({ callId: callId(n), caller: from, called });

function setup(options = {}) {
  let saved = [];
  const finished = [];
  const controller = createCallbackHandoff({
    target, served: [primary, tollFree], rules: { read: () => saved, write: (next) => { saved = next; } },
    onFinished: (call, result) => finished.push(result), ...options,
  });
  return { controller, finished };
}

test("late initiation after parent or child ended never triggers an alert",()=>{
  for(const parent of [true,false]){
    const events=[];
    const {controller}=setup({onOwnerDial:event=>events.push(event)});
    controller.arm({caller,destination:target,label:"Saved"});
    const {token}=controller.begin(inbound(11));
    if(parent)controller.parentEnded(token,callId(11));
    else controller.legEnded(token,callId(11),"completed");
    controller.legInitiated(token,{ParentCallSid:callId(11),CallSid:callId(12),To:target});
    assert.deepEqual(events,[]);
  }
});

test("a signed owner leg initiation triggers the saved callback notification once", async () => {
  const events = [];
  const {controller} = setup({onOwnerDial: event => events.push(event)});
  controller.arm({caller, destination:target, label:"Private test results"});
  const attempt = controller.begin(inbound(11));
  assert.match(controller.voiceResponse(attempt), /initiated completed/);
  const authToken = "test-only", publicDomain = "voice.example.test";
  let handler;
  registerHandoffRoutes({post(_, fn){handler=fn;}},controller,{authToken, publicDomain});
  const url = "/handoff/" + attempt.token + "/leg-status";
  const body = {ParentCallSid:callId(11), CallSid:callId(12), CallStatus:"initiated", To:target};
  const reply = {code(){return this;},send(){}};
  const req = {url, body, params:{token:attempt.token, step:"leg-status"},headers:{}};
  await handler(req,reply);
  assert.deepEqual(events,[]);
  req.headers["x-twilio-signature"] = twilio.getExpectedTwilioSignature(authToken,"https://"+publicDomain+url,body);
  await handler(req,reply);
  await handler(req,reply);
  assert.deepEqual(JSON.parse(JSON.stringify(events)),[{to:target,source:"saved_rule",callerId:caller}]);
});

test("a saved-rule caller counts as connecting until the bridge ends, or its callback is long overdue", () => {
  let clock = 0;
  const { controller } = setup({ now: () => clock });
  const arm = () => controller.arm({ caller, destination: target, label: "Saved", ttlHours: 24 });
  arm();
  assert.equal(controller.connecting(), false);
  const first = controller.begin(inbound(11));
  assert.equal(controller.connecting(), true);
  controller.accept(first.token, "1", callId(12));
  assert.equal(controller.connecting(), true, "the owner is talking to the caller");
  controller.done(first.token, callId(11), "completed", true, 60);
  assert.equal(controller.connecting(), false);
  arm();
  const missed = controller.begin(inbound(12));
  controller.done(missed.token, callId(12), "no-answer", false);
  assert.equal(controller.connecting(), true, "the caller is still on the line, on the way to message-taking");
  clock += 60_000;
  assert.equal(controller.connecting(), false, "the caller hung up or was turned away on the way");
  assert.ok(controller.begin(inbound(13)));
  clock += 4 * 3600000;
  assert.equal(controller.connecting(), false);
});

test("a pre-saved caller gets the same bridge and completion only once", () => {
  const connected = [];
  const { controller, finished } = setup({ onAccepted: (call, sid) => connected.push([call.callId, sid]) });
  const call = inbound(1);
  controller.arm({ caller, destination: target });
  const state = controller.begin(call);
  assert.equal(controller.begin(call), state);
  assert.equal(controller.connect({ callId: call.callId, destination: primary }).status, "target_not_configured");
  assert.equal(controller.connect({ callId: call.callId, destination: target }).phase, "ringing");
  assert.match(controller.voiceResponse(state), /answerOnBridge="true"/);
  assert.match(controller.voiceResponse(state), /\+12025550111/);
  assert.match(controller.screen(state.token), /Press one to accept/);
  assert.doesNotMatch(controller.accept(state.token, "1", callId(2)), /Hangup/);
  controller.accept(state.token, "1", callId(2));
  assert.deepEqual(connected, [[callId(1), callId(2)]]);
  assert.equal(controller.done(state.token, callId(99), "completed"), null);
  assert.match(controller.done(state.token, call.callId, "completed", true, 25), /Hangup/);
  controller.done(state.token, call.callId, "completed", true, 25);
  assert.equal(finished.length, 1);
  assert.equal(finished[0].outcome, "bridged");
  assert.equal(finished[0].duration_seconds, 25);
});

test("unmatched calls and unaccepted destination legs go to message handling", async () => {
  const { controller, finished } = setup();
  assert.equal(await controller.begin(inbound(2)), null);
  assert.equal(controller.connect({ callId: callId(2), destination: target }).status, "call_not_ready");

  controller.arm({ caller, destination: target });
  const state = await controller.begin(inbound(3, caller, primary));
  assert.equal(controller.accept(state.token, "7"), controller.screen(state.token));
  assert.match(controller.screen(state.token), /<Gather /);
  assert.match(controller.accept(state.token, "2"), /Hangup/);
  assert.doesNotMatch(controller.accept(state.token, "7"), /<Gather /);
  // An answered destination, including voicemail, is insufficient without key 1.
  assert.match(controller.done(state.token, callId(3), "completed"), /\/twiml\?handoff_fallback=1/);
  assert.equal(controller.missed(callId(3)).outcome, "target_declined");
  assert.equal(finished.length, 0);
  assert.equal((await controller.begin(inbound(4))).source, "saved_rule");
});

test("saved rules survive reopening the store and are consumed by one accepted bridge", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "callwright-handoff-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "rules.json");
  const first = setup({ rules: createHandoffRuleStore(file) }).controller;
  assert.equal(first.arm({ caller, destination: target }).status, "armed");
  const second = setup({ rules: createHandoffRuleStore(file) }).controller;
  assert.equal(second.begin(inbound(10, "+12025550119")), null);
  const state = await second.begin(inbound(11));
  assert.equal(second.begin(inbound(12)), null);
  second.accept(state.token, "1");
  second.done(state.token, state.call.callId, "completed", true);
  assert.equal(second.begin(inbound(13)), null);
  assert.equal(first.arm({ caller: target, destination: target }).status, "invalid_caller");
  assert.equal(setup({ target: primary }).controller.enabled, false);
});

test("handoff callbacks and inbound verification require Twilio signatures", async () => {
  let handler;
  const secret = "unit-test-only";
  const domain = "voice.example.test";
  const { controller } = setup();
  const authenticate = registerHandoffRoutes({ post(_route, fn) { handler = fn; } }, controller, { authToken: secret, publicDomain: domain });
  const url = "/handoff/invalid/done";
  const body = { CallSid: callId(1), DialCallStatus: "completed" };
  const req = { url, body, headers: {}, params: { token: "invalid", step: "done" } };
  const reply = { code(status) { this.status = status; return this; }, type() { return this; }, send(body) { return body; } };
  await handler(req, reply);
  assert.equal(reply.status, 403);
  req.headers["x-twilio-signature"] = twilio.getExpectedTwilioSignature(secret, "https://" + domain + url, body);
  assert.equal(authenticate(req), true);
  await handler(req, reply);
  assert.equal(reply.status, 404);
  assert.equal(authenticate({ ...req, body: { ...body, DialCallStatus: "busy" } }), false);
});

test("a grouped rule matches either number and pressing one consumes the whole group across restarts", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "callwright-handoff-group-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createHandoffRuleStore(path.join(dir, "rules.json"));
  const alternate = "+12025550120";
  const { controller } = setup({ rules: store });
  const rule = controller.arm({ callers: [alternate, caller, alternate], destination: target, label: "Kia service", evidence: "Matched from your voicemail." });
  assert.equal(rule.status, "armed");
  assert.deepEqual(controller.list().rules[0].caller_numbers, [caller, alternate]);
  assert.equal(controller.arm({ caller, destination: target }).status, "caller_already_armed");
  const attempt = await controller.begin(inbound(20, alternate));
  assert.match(controller.screen(attempt.token), /Kia service.*Matched from your voicemail/);
  assert.equal(controller.begin(inbound(21, caller)), null);
  controller.accept(attempt.token, "1");
  assert.equal(setup({ rules: store }).controller.list().rules.length, 1);
  controller.done(attempt.token, attempt.call.callId, "completed", true);
  const restarted = setup({ rules: store }).controller;
  assert.deepEqual(restarted.list().rules, []);
  assert.equal(restarted.begin(inbound(22, caller)), null);
});

test("an answered call reuses the bridge, does not ring again on duplicate, and reports after message-taking resumes", async () => {
  const redirects = [];
  const outcomes = [];
  const { controller } = setup({
    redirect: async (attempt) => { redirects.push(attempt); return "redirected"; },
    onResult: (result) => outcomes.push(result),
  });
  assert.equal(controller.begin(inbound(30)), null);
  assert.equal(controller.connect({ callId: callId(30), destination: target }).status, "call_not_ready");
  controller.ready(callId(30));
  const request = { callId: callId(30), destination: target, key: "routine-30" };
  const pending = controller.connect(request);
  assert.equal(controller.connect(request).status, "duplicate");
  const result = await pending;
  assert.equal(result.phase, "answered");
  assert.equal(redirects.length, 1);
  assert.match(controller.bridge(result.attempt_id, callId(30)), /One moment while I try to connect you/);
  assert.equal(controller.bridge(result.attempt_id, callId(99)), null);
  assert.match(controller.done(result.attempt_id, callId(30), "no-answer", false), /handoff_fallback=1/);
  assert.equal(outcomes.length, 0);
  assert.equal(controller.ready(callId(30)), true);
  assert.equal(outcomes[0].outcome, "target_no_answer");
  assert.equal(outcomes[0].resumed_message_taking, true);
  assert.equal(controller.connect(request).attempt_status, "target_no_answer");
  assert.equal(controller.connect({ ...request, key: "different-key" }).status, "duplicate");
});

test("a definite failed redirect permits a new key while an uncertain redirect prevents a second ring", async () => {
  const responses = ["retryable", "unconfirmed"];
  let redirects = 0;
  const outcomes = [];
  const { controller } = setup({
    redirect: () => { redirects++; return responses.shift(); },
    onResult: (result) => outcomes.push(result),
  });
  controller.begin(inbound(40));
  controller.ready(callId(40));
  const request = { callId: callId(40), destination: target, key: "first" };
  assert.equal((await controller.connect(request)).retryable, true);
  assert.equal(controller.connect(request).status, "duplicate");
  assert.equal((await controller.connect({ ...request, key: "retry" })).status, "redirect_unconfirmed");
  assert.equal(controller.connect({ ...request, key: "never" }).status, "duplicate");
  assert.equal(redirects, 2);
  controller.end(callId(40));
  assert.equal(outcomes.at(-1).outcome, "caller_hung_up");
  assert.equal(controller.connect({ ...request, key: "late" }).status, "call_ended_before_request");
});

test("screen-first mode lets saved rules ring before screening and does not ring twice after a miss", () => {
  const { controller } = setup({ screenFirst: true });
  assert.equal(controller.screenFirst, true);
  assert.equal(controller.arm({ caller, destination: target }).status, "armed");
  const unknown = inbound(42, "+12025550199");
  assert.equal(controller.begin(unknown), null);
  assert.equal(controller.connect({ callId: unknown.callId, destination: target }).status, "caller_request_required");

  const known = inbound(43);
  const saved = controller.begin(known);
  assert.equal(saved.source, "saved_rule");
  assert.equal(saved.phase, "ringing");
  assert.equal(controller.connect({ callId: known.callId, destination: target }).attempt_id, saved.token);
  assert.match(controller.done(saved.token, known.callId, "no-answer", false), /handoff_fallback=1/);
  assert.equal(controller.ready(known.callId), true);
  assert.equal(controller.connectScreened(known.callId, { name: "Cathy", reason: "an appointment" }).status, "duplicate");
  assert.equal(controller.list().rules.length, 1);
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
function transcribing(options = {}) {
  const updates = [], events = [], fail = {};
  const parts = setup({
    publicDomain: "voice.example.test", moveDelayMs: 0, canTranscribe: () => true,
    client: () => ({ calls: (sid) => ({ async update(change) { if (fail[sid]) throw fail[sid]; updates.push({ sid, ...change }); } }) }),
    onAccepted: () => events.push("accepted"), onTranscribe: (call, sid) => events.push(["transcribe", call.callId, sid]),
    onCallerEnded: () => events.push("caller ended"), ...options,
  });
  parts.controller.arm({ caller, destination: target, label: "Kia" });
  const { token } = parts.controller.begin(inbound(1));
  const join = (n, room = "CF1") => parts.controller.roomEvent(token, { StatusCallbackEvent: "participant-join", ConferenceSid: room, CallSid: callId(n), Timestamp: "2026-12-29T15:00:00Z" });
  return { ...parts, updates, events, fail, token, join };
}

test("key 1 on a direct ring tells the caller first, then transcribes once both have joined", async () => {
  const { controller, finished, updates, events, token, join } = transcribing();
  assert.match(controller.screen(token), /one to accept with a transcript, .* or three to accept without one/);
  const held = controller.accept(token, "1", callId(2));
  assert.match(held, /<Pause length="5"\/>/);
  assert.equal(controller.accept(token, "1", callId(2)), held);
  await tick();
  assert.equal(updates.length, 1);
  assert.equal(updates[0].sid, callId(2));
  assert.match(updates[0].twiml, /with a transcript\.<\/Say><Dial><Conference/);
  const moved = await controller.done(token, callId(1), "completed", false);
  assert.match(moved, /^.*<Response><Say>This call is being transcribed\.<\/Say><Dial action="[^"]*\/room-done"><Conference/);
  assert.equal(moved.match(/>(callwright-direct-[^<]+)</)[1], updates[0].twiml.match(/>(callwright-direct-[^<]+)</)[1]);
  join(2);
  assert.deepEqual(events, []);
  join(1); join(1);
  assert.deepEqual(events, [["transcribe", callId(1), callId(2)]]);
  assert.equal(controller.connecting(), true, "a deploy must wait for this call");
  // The caller hung up: Twilio may skip the Dial action, so the conference event finishes the call.
  controller.roomEvent(token, { StatusCallbackEvent: "conference-end", ConferenceSid: "CF1", Timestamp: "2026-12-29T15:00:30Z" });
  assert.deepEqual([finished.length, finished[0].outcome, finished[0].duration_seconds], [1, "bridged", 30]);
  assert.match(controller.roomDone(token, callId(1)), /<Hangup/);
  assert.equal(finished.length, 1);
  assert.equal(controller.connecting(), false);
  assert.deepEqual(controller.list().rules, [], "the one-time rule is used up");
});

test("a direct ring connects without a transcript when the caller could not hear the notice", async () => {
  for (const heard of [true, false]) {
    const voice = { prepare() {}, render: (xml) => xml.replace(/<Say>.*?<\/Say>/g, "<Play>clip</Play>"), fetched: () => heard };
    const { controller, events, token, join } = transcribing({ voice });
    controller.screen(token);
    controller.accept(token, "1", callId(2));
    assert.match(await controller.done(token, callId(1), "completed", false), /<Play>clip<\/Play><Dial/);
    join(2); join(1);
    assert.deepEqual(events, [heard ? ["transcribe", callId(1), callId(2)] : "accepted"]);
  }
});

test("key 3 on a direct ring never moves either phone", async () => {
  const { controller, finished, updates, events, token } = transcribing();
  controller.screen(token);
  assert.doesNotMatch(controller.accept(token, "3", callId(2)), /Pause|Hangup/);
  await tick();
  assert.deepEqual([updates, events], [[], ["accepted"]]);
  assert.match(controller.done(token, callId(1), "completed", true, 9), /<Hangup/);
  assert.equal(finished[0].duration_seconds, 9);
  const off = transcribing({ canTranscribe: () => false });
  assert.doesNotMatch(off.controller.screen(off.token), /three/);
  assert.match(off.controller.accept(off.token, "3", callId(2)), /<Gather/);
});

test("a direct ring connects without a transcript when another call took it while the phone rang", async () => {
  let free = true;
  const { controller, updates, events, token } = transcribing({ canTranscribe: () => free });
  assert.match(controller.screen(token), /three/);
  free = false;
  assert.doesNotMatch(controller.accept(token, "1", callId(2)), /Pause|Hangup|Gather/);
  await tick();
  assert.deepEqual([updates, events], [[], ["accepted"]]);
});

test("a refused move connects the two as key 3 would", async () => {
  const { controller, finished, events, fail, token } = transcribing();
  fail[callId(2)] = Object.assign(Error("refused"), { status: 400 });
  controller.screen(token);
  controller.accept(token, "1", callId(2));
  await tick();
  assert.deepEqual(events, ["accepted"]);
  assert.match(controller.done(token, callId(1), "completed", true, 12), /<Hangup/);
  assert.equal(finished[0].outcome, "bridged");
});

test("an owner who leaves during the move sends the caller to message-taking and keeps the rule", async () => {
  for (const when of ["before the caller moves", "after the caller moves"]) {
    const { controller, finished, updates, events, token, join } = transcribing();
    controller.screen(token);
    controller.accept(token, "1", callId(2));
    await tick();
    join(2);
    if (when.startsWith("before")) {
      controller.legEnded(token, callId(1), "completed");
      assert.match(await controller.done(token, callId(1), "completed", false), /handoff_fallback=1/);
      assert.equal(updates.length, 1);
    } else {
      await controller.done(token, callId(1), "completed", false);
      controller.legEnded(token, callId(1), "completed");
      await tick();
      assert.match(updates[1].url, /\/twiml\?handoff_fallback=1$/);
      assert.equal(updates[1].sid, callId(1));
      join(1, "CF2");   // a late join must not look like a connection
    }
    assert.equal(controller.missed(callId(1)).outcome, "target_unconfirmed");
    assert.deepEqual([finished, events], [[], []]);
    assert.equal(controller.list().rules.length, 1);
    assert.equal(controller.ready(callId(1)), true);
  }
});

test("a caller who hangs up during the notice releases the owner", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
  const { controller, updates, events, fail, token, join } = transcribing();
  controller.screen(token);
  controller.accept(token, "1", callId(2));
  t.mock.timers.tick(1);
  await settle();
  await controller.done(token, callId(1), "completed", false);
  join(2);
  fail[callId(1)] = Object.assign(Error("not in progress"), { status: 400 });
  t.mock.timers.tick(15_000);
  await settle();
  assert.deepEqual(events, ["caller ended"]);
  assert.deepEqual(updates.at(-1), { sid: callId(2), status: "completed" });
  assert.equal(controller.connecting(), false);
});
