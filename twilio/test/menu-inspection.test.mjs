import assert from "node:assert/strict";
import test from "node:test";
import { createMenuInspection, inspectionAwareAnalysis, keypadToolContext, menuInspectionOutcome } from "../src/menu-inspection.mjs";

test("menu inspection waits for quiet, invalidates stale actions and sends one frame", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1 });
  const requests = [];
  const frames = [];
  const socket = { readyState: 1, OPEN: 1, send(frame, cb) { frames.push(JSON.parse(frame)); cb(); } };
  const provider = {
    getWebSocket: () => socket,
    modelSend: (_sid, event) => requests.push(event.type),
  };
  const call = { connectedAt: 1, callSid: "this-call" };
  const inspection = createMenuInspection({ call, isActive: () => true, onDecision() {}, onTone() {} });
  const press = (id, keys = "2", sid = call.callSid) =>
    keypadToolContext.run({ conversationId: sid, actionId: id }, () => inspection.press({ keys }));
  inspection.transcript(1, provider, "stream");
  inspection.audio(1500);
  assert.equal(inspection.tick(2000), null);
  assert.deepEqual(requests, []);
  inspection.tick(3200);
  assert.deepEqual(requests, ["response.create"]);
  assert.equal((await press("a", "2", "different-call")).status, "duplicate_or_missing_action");
  inspection.audio(3210);
  assert.equal((await press("a")).status, "wait_for_next_prompt");
  inspection.response("response.completed");
  inspection.transcript(3220, provider, "stream");
  t.mock.timers.setTime(5000);
  inspection.tick(Date.now());
  assert.equal((await press("b", "12")).status, "key_sequence_not_authorized");
  assert.equal((await press("c")).status, "queued");
  assert.equal((await press("d")).status, "wait_for_next_prompt");
  assert.deepEqual(frames, [{ event: "dtmf", streamSid: "stream", dtmf: { digits: "2" } }]);
  assert.equal(inspection.tick(7000), null);
  inspection.transcript(7100, provider, "stream");
  assert.equal(inspection.tick(7200), null);
  assert.equal(inspection.tick(8900), "hangup.menu_inspection_complete");
});

test("a courtesy response stays muted until an in-scope live-person decision", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 2000 });
  const events = [];
  const provider = { modelSend: (_id, event) => events.push(event.type) };
  const call = { connectedAt: 1, callSid: "this-call" };
  const inspection = createMenuInspection({ call, isActive: () => true, onTone() {}, onDecision() {} });
  inspection.transcript(1, provider, "stream");
  assert.equal(inspection.speechAllowed, false);
  assert.equal(inspection.apologize().status, "wait_for_live_person");
  inspection.tick(Date.now());
  assert.equal(inspection.speechAllowed, false);
  const result = keypadToolContext.run({ conversationId: "this-call", actionId: "greeting" }, () => inspection.apologize());
  assert.equal(result.status, "apology_authorized");
  assert.equal(inspection.speechAllowed, true);
  assert.deepEqual(events, ["response.create", "session.commentary.append"]);
  assert.equal(inspection.tick(5000, 2300), "hangup.menu_inspection_human");
});

test("menu inspection outcome uses playback and submenu capture rather than appointment details", () => {
  const complete = { evt: "hangup.menu_inspection_complete" };
  const playback = { evt: "phone_menu.playback_mark" };
  assert.equal(menuInspectionOutcome([complete, playback]).outcome.successful, true);
  assert.equal(menuInspectionOutcome([complete]).outcome.status, "partial");
  assert.equal(menuInspectionOutcome([playback]).outcome.successful, false);
});

test("saved inspections with old analysis are corrected when read", () => {
  const stale = { outcome: { source: "custom_status", status: "failed" } };
  const events = [{ evt: "hangup.menu_inspection_complete" }, { evt: "phone_menu.playback_mark" }];
  assert.equal(inspectionAwareAnalysis({ analysis: stale, events }).outcome.status, "completed");
  assert.equal(inspectionAwareAnalysis({ analysis: stale, events: [] }), stale);
});

test("navigation accepts the approved public ID, waits for a new prompt, and verifies an answer quote", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 2000 });
  const sent = [];
  const recorded = [];
  const socket = { readyState: 1, OPEN: 1, send(frame, cb) { sent.push(JSON.parse(frame).dtmf.digits); cb(); } };
  const provider = { getWebSocket: () => socket, modelSend() {} };
  const call = { connectedAt: 1, callSid: "this-call" };
  const menu = createMenuInspection({
    call, sequence: "7136", isActive: () => true, onTone() {},
    onDecision: (event, data) => { if (event === "phone_menu.answer") recorded.push(data.answer); },
  });
  const tool = (actionId, callback) => keypadToolContext.run({ conversationId: call.callSid, actionId }, callback);
  menu.transcript(1, provider, "stream", "Enter your stop ID.");
  menu.tick(Date.now());
  assert.equal((await tool("wrong-id", () => menu.press({ keys: "7137" }))).status, "key_sequence_not_authorized");
  assert.equal((await tool("right-id", () => menu.press({ keys: "7136" }))).status, "queued");
  assert.equal((await tool("early", () => menu.press({ keys: "2" }))).status, "wait_for_next_prompt");
  menu.response("response.completed");
  menu.transcript(3000, provider, "stream", " The next bus is due in seven minutes.");
  t.mock.timers.setTime(5000);
  menu.tick(Date.now());
  assert.equal(tool("wrong-quote", () => menu.finish({ status: "found", quote: "The next bus is due in six minutes." })).status, "quote_not_found");
  assert.equal(tool("right-quote", () => menu.finish({ status: "found", quote: "The next bus is due in seven minutes." })).status, "ending");
  assert.equal(menu.tick(Date.now()), "hangup.menu_navigation_complete");
  assert.deepEqual(sent, ["7136"]);
  assert.deepEqual(recorded, ["The next bus is due in seven minutes."]);
});

test("navigation can record an answer given before any keypress", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 2000 });
  const call = { connectedAt: 1, callSid: "this-call" };
  const provider = { modelSend() {} };
  const menu = createMenuInspection({ call, sequence: "7136", isActive: () => true, onTone() {}, onDecision() {} });
  menu.transcript(1, provider, "stream", "The office is open until 6.");
  menu.tick(Date.now());
  const result = keypadToolContext.run({ conversationId: call.callSid, actionId: "answer" }, () => (
    menu.finish({ status: "found", quote: "The office is open until 6." })
  ));
  assert.equal(result.status, "ending");
});

test("navigation blocks operator and help shortcuts before sending any tone", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 2000 });
  for (const keys of ["0", "*", "#"]) {
    const call = { connectedAt: 1, callSid: "this-call" };
    const provider = { modelSend() {} };
    const menu = createMenuInspection({ call, sequence: "7136", isActive: () => true, onTone: () => assert.fail("tone sent"), onDecision() {} });
    menu.transcript(1, provider, "stream", "Press 0 for an operator.");
    menu.tick(Date.now());
    const result = await keypadToolContext.run({ conversationId: call.callSid, actionId: "shortcut" }, () => menu.press({ keys }));
    assert.equal(result.status, "shortcut_blocked");
    assert.equal(menu.tick(Date.now()), "hangup.menu_inspection_stopped");
  }
});

test("phone-number entry requires one exact sequence and a current prompt quote", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 2000 });
  const frames = [];
  const socket = { OPEN: 1, readyState: 1, send(frame, cb) { frames.push(JSON.parse(frame)); cb(); } };
  const provider = { getWebSocket: () => socket, modelSend() {} };
  const call = { connectedAt: 1, callSid: "this-call" };
  const menu = createMenuInspection({
    call, sequence: "2025550123#", phoneNumber: true, isActive: () => true, onTone() {}, onDecision() {},
  });
  const prompt = "Enter the phone number on your account followed by pound.";
  menu.transcript(1, provider, "stream", prompt);
  menu.tick(Date.now());
  const press = (id, keys, prompt_quote) => keypadToolContext.run(
    { conversationId: call.callSid, actionId: id }, () => menu.press({ keys, prompt_quote }),
  );
  assert.equal((await press("missing", "2025550123#")).status, "phone_number_prompt_required");
  assert.equal((await press("made-up", "2025550123#", "Enter your telephone number now")).status, "phone_number_prompt_required");
  assert.equal((await press("wrong", "2025550123", prompt)).status, "key_sequence_not_authorized");
  assert.equal((await press("right", "2025550123#", prompt)).status, "queued");
  assert.deepEqual(frames, [{ event: "dtmf", streamSid: "stream", dtmf: { digits: "2025550123#" } }]);
});
