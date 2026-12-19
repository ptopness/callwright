import assert from "node:assert/strict";
import test from "node:test";
import { createMenuInspection, inspectionAwareAnalysis, menuInspectionOutcome } from "../src/menu-inspection.mjs";

function replay(t, { decide, mode = "inspect", sequence, phoneNumber, wrongNumber, allowVoicemail = false } = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: 1 });
  const frames = [];
  const requests = [];
  const speech = [];
  const events = [];
  const socket = { OPEN: 1, readyState: 1, send(frame, cb) { frames.push(JSON.parse(frame).dtmf.digits); cb(); } };
  const provider = { getWebSocket: () => socket, modelSend: (_id, event) => speech.push(event.content) };
  let active = true;
  const menu = createMenuInspection({
    call: { connectedAt: 1, callSid: "this-call" }, isActive: () => active, mode, phoneNumber, sequence, wrongNumber,
    decide(input) { requests.push(input); return decide(input); },
    onVoicemail: allowVoicemail ? () => speech.push("confirmed voicemail") : undefined,
    onTone() {}, onDecision: (evt, details) => events.push({ evt, ...details }),
  });
  return {
    menu, frames, requests, speech, events,
    deactivate() { active = false; },
    hear(text, now = Date.now()) { t.mock.timers.setTime(now); menu.transcript(now, provider, "stream", text); },
    async tick(now) {
      t.mock.timers.setTime(now);
      const reason = menu.tick(now);
      await new Promise(setImmediate);
      return reason;
    },
  };
}

test("auto ignores ordinary greetings, numbers, hold and incomplete prompts without model requests", async (t) => {
  const r = replay(t, { mode: "auto", decide: () => ({ action: "stop" }) });
  let now = 1;
  for (const line of ["Hello?", "Thank you for calling Green Valley Home Services. How can I help?",
    "I have two appointments at 3.", "Please hold.", "Leave a message after the tone.", "For service, press…"]) {
    r.hear(line, now);
    assert.equal(await r.tick(now += 2000), null);
  }
  assert.equal(await r.tick(220000), null);
  assert.equal(r.requests.length, 0);
  assert.equal(r.menu.speechAllowed, true);
});

test("auto routes each fresh submenu once, including fragmented Spanish prompts", async (t) => {
  const r = replay(t, { mode: "auto", decide: ({ transcript }) => ({
    action: "press", keys: transcript.includes("dos") ? "2" : "3", quote: transcript.trim(),
  }) });
  r.hear("Para consultar el horario, pulse");
  r.hear(" dos.", 400);
  r.menu.audio(800);
  await r.tick(2100);
  assert.equal(r.requests.length, 0);
  await r.tick(2600);
  r.hear("Para consultar el horario, pulse dos.", 3000);
  await r.tick(5000);
  r.hear("Press 3 for Sunday hours.", 5100);
  await r.tick(7100);
  assert.deepEqual(r.frames, ["2", "3"]);
  assert.equal(r.requests.length, 2);
  assert.equal(r.requests[1].afterKeypress, true);
});

test("auto cancels stale decisions on barge-in and never reuses the old prompt", async (t) => {
  let resolve;
  const quote = "For parts, press 3.";
  const r = replay(t, { mode: "auto", decide: () => new Promise(done => { resolve = done; }) });
  r.hear(quote);
  await r.tick(2000);
  r.menu.audio(2100);
  resolve({ action: "press", quote, keys: "3" });
  await r.tick(2200);
  r.hear("Hello, this is the parts desk.", 2300);
  await r.tick(4200);
  assert.equal(r.requests.length, 1);
  assert.deepEqual(r.frames, []);
  assert.deepEqual(r.speech, []);
});

test("auto refuses unsafe, mismatched and stale choices and leaves conversation control to GPT-Live", async (t) => {
  let result;
  const r = replay(t, { mode: "auto", decide: () => { if (!result) throw Error("offline"); return result; } });
  let now = 1;
  for (const [text, keys, action = "press"] of [
    ["For parts, press 2.", "3"], ["Press 4 for emergency dispatch.", "4"],
    ["Press 5 to authorize payment.", "5"], ["Press 6 for service.", "67"],
    ["For sales, press 7.", "", "human"], ["For hours, press 8.", "", "stop"],
    ["For bookings, press 9.", null],
  ]) {
    result = keys === null ? null : { action, keys, quote: text };
    r.hear(text, now);
    assert.equal(await r.tick(now += 2000), null);
  }
  assert.ok(r.events.some(e => e.evt === "phone_menu.decision_failed"));
  assert.deepEqual(r.frames, []);
  assert.deepEqual(r.speech, []);
});

test("auto requires a complete route, not a clipped quote or a prefix of a longer value", async (t) => {
  let quote;
  const r = replay(t, { mode: "auto", decide: () => ({ action: "press", keys: "3", quote }) });
  let now = 1;
  for (const [line, fragment] of [
    ["To authorize payment, press 3.", "press 3"],
    ["Press 3 for emergency service.", "Press 3 for emergency service."],
    ["Press 3 for service and authorize payment.", "Press 3 for service"],
    ["For billing, press 1. For service, press 30.", "For service, press 3"],
    ["Please press 3.", "Please press 3."],
    ["For the operator, press 3 or 4.", "For the operator, press 3"],
    ["Do not press 3 for service.", "press 3 for service"],
    ["For sales, press 3 then two.", "For sales, press 3"],
  ]) {
    quote = fragment;
    r.hear(line, now);
    await r.tick(now += 2000);
  }
  assert.deepEqual(r.frames, []);
});

test("auto distinguishes an unrelated emergency notice from the requested department", async (t) => {
  const quote = "For scheduling, press one.";
  const r = replay(t, { mode: "auto", decide: () => ({ action: "press", keys: "1", quote }) });
  r.hear(quote + " For emergencies, hang up and dial 911.");
  await r.tick(2000);
  assert.deepEqual(r.frames, ["1"]);
});

test("auto waits for a split keypad instruction even after a quiet interval", async (t) => {
  const quote = "For service, press two.";
  const r = replay(t, { mode: "auto", decide: () => ({ action: "press", keys: "2", quote }) });
  r.hear("For service, press");
  await r.tick(2000);
  assert.equal(r.requests.length, 0);
  r.hear(" two.", 2200);
  await r.tick(4000);
  assert.deepEqual(r.frames, ["2"]);
});

test("auto allows fresh repetitions after errors or interruptions within the request budget", async (t) => {
  const quote = "For hours press two.";
  let resolve;
  const r = replay(t, { mode: "auto", decide: () => {
    if (r.requests.length === 2) return new Promise(done => { resolve = done; });
    if (r.requests.length === 3) return { action: "press", keys: "2", quote };
    throw Error("offline");
  } });
  r.hear(quote);
  await r.tick(2000);
  r.hear(quote, 2100);
  await r.tick(4000);
  assert.equal(r.requests.length, 2);
  r.menu.audio(4100);
  resolve({ action: "press", keys: "2", quote });
  await r.tick(4200);
  assert.deepEqual(r.frames, []);
  r.hear(quote, 4300);
  await r.tick(6200);
  assert.deepEqual(r.frames, ["2"]);
  for (let i = 0; i < 10; i++) {
    r.hear("For service press one.", 6500 + 2000*i);
    await r.tick(8400 + 2000*i);
  }
  assert.equal(r.requests.length, 8);
});

test("auto separates emergency options from adjacent safe choices", async (t) => {
  const quote = "for appointments, press two.";
  const r = replay(t, { mode: "auto", decide: () => ({ action: "press", keys: "2", quote }) });
  r.hear("For emergency dispatch, press one, " + quote);
  await r.tick(2000);
  assert.deepEqual(r.frames, ["2"]);
});

test("auto requires an actual voicemail invitation and carrier signal", async (t) => {
  const quote = "Please leave a message after the tone.";
  const r = replay(t, { mode: "auto", allowVoicemail: true, decide: () => ({ action: "voicemail", quote }) });
  r.hear(quote);
  await r.tick(2000);
  assert.deepEqual(r.speech, []);
  r.menu.markRecordingReady();
  assert.deepEqual(r.speech, ["confirmed voicemail"]);
});

test("auto deduplicates the same option across changing announcements", async (t) => {
  let quote = "For parts, press two";
  const r = replay(t, { mode: "auto", decide: () => ({ action: "press", keys: "2", quote }) });
  r.hear("For sales, press one. For parts, press two.");
  await r.tick(2000);
  quote = "for parts press 2";
  r.hear("Again, for parts press 2.", 2100);
  await r.tick(4000);
  assert.deepEqual(r.frames, ["2"]);
});

test("inspection assembles transcript fragments and waits for the recording before a single grounded key", async (t) => {
  const quote = "press 3 for parts";
  const r = replay(t, { decide: () => ({ action: "press", keys: "3", quote }) });
  r.hear("Please press 1 for service, or press 3 for", 1);
  r.menu.audio(1300);
  r.hear(" parts. If you need further assistance, press zero.", 1500);
  await r.tick(2000);
  assert.equal(r.requests.length, 0);
  await r.tick(3300);
  assert.equal(r.requests[0].transcript, "Please press 1 for service, or press 3 for parts. If you need further assistance, press zero.");
  assert.deepEqual(r.frames, ["3"]);
  assert.equal(await r.tick(5500), null);
  r.hear("Welcome to the parts menu.", 5600);
  assert.equal(await r.tick(7500), "hangup.menu_inspection_complete");
  assert.equal(r.requests.length, 1);
});

test("new incoming audio or an ended call invalidates an in-flight decision", async (t) => {
  const quote = "Press 3 for parts.";
  let complete;
  const r = replay(t, { mode: "inquiry", decide: () => new Promise((resolve) => { complete = resolve; }) });
  r.hear(quote);
  await r.tick(2000);
  r.menu.audio(2300);
  complete({ action: "press", keys: "3", quote });
  await r.tick(2400);
  assert.deepEqual(r.frames, []);
  await r.tick(4200);
  assert.equal(r.requests.length, 1);
  r.hear(" Please make your selection.", 4300);
  await r.tick(6200);
  r.deactivate();
  complete({ action: "press", keys: "3", quote });
  await r.tick(6250);
  assert.deepEqual(r.frames, []);
});

test("inquiry waits for a grounded greeting, then releases speech under the usual brief", async (t) => {
  const r = replay(t, { mode: "inquiry", decide: ({ transcript }) => ({
    action: "human", quote: transcript.endsWith("¿Hola?") ? "¿Hola?" : "Invented greeting",
  }) });
  r.hear("Gracias por llamar.");
  await r.tick(2000);
  assert.equal(r.menu.speechAllowed, false);
  r.hear(" ¿Hola?");
  await r.tick(4000);
  assert.equal(r.menu.speechAllowed, true);
  assert.match(r.speech[0], /original call objective/);
  assert.equal(await r.tick(50000), null);
});

test("inspection authorizes only a courtesy reply on a grounded live greeting", async (t) => {
  const r = replay(t, { decide: () => ({ action: "human", quote: "Hello?" }) });
  r.hear("Hello?");
  await r.tick(2000);
  assert.equal(r.menu.speechAllowed, true);
  assert.match(r.speech[0], /Sorry to bother you/);
  assert.equal(await r.tick(11000), "hangup.menu_inspection_human");
});

test("a one-call menu test says only the requested apology and then ends", async (t) => {
  const r = replay(t, { mode: "inquiry", wrongNumber: true, decide: () => ({ action: "human", quote: "Parts, hello?" }) });
  r.hear("Parts, hello?");
  await r.tick(2000);
  assert.equal(r.menu.speechAllowed, true);
  assert.equal(r.menu.continueConversation, false);
  assert.deepEqual(r.speech, ["A person answered. Say exactly: Sorry, wrong number. Then call end_call."]);
  assert.equal(await r.tick(11000), "hangup.phone_menu_inquiry_human");
});

test("ordinary calls require both a grounded greeting and a carrier recording signal before voicemail", async (t) => {
  const text = "Leave a message after the tone.";
  const r = replay(t, { mode: "inquiry", allowVoicemail: true, decide: () => ({ action: "voicemail", quote: text }) });
  r.hear(text);
  await r.tick(2000);
  assert.equal(r.menu.speechAllowed, false);
  assert.equal(r.requests[0].allowVoicemail, true);
  r.menu.markRecordingReady();
  assert.equal(r.menu.speechAllowed, true);
  assert.equal(r.menu.continueConversation, true);
  r.menu.markRecordingReady();
  assert.deepEqual(r.speech, ["confirmed voicemail"]);
});

test("the carrier recording signal on its own cannot permit speech", async (t) => {
  const r = replay(t, { mode: "inquiry", allowVoicemail: true, decide: () => ({ action: "wait" }) });
  r.menu.markRecordingReady();
  r.hear("For repairs, press four.");
  await r.tick(2000);
  assert.equal(r.menu.speechAllowed, false);
  assert.deepEqual(r.speech, []);
});

test("navigation checks the current quote, blocks repeats and allows a different submenu decision", async (t) => {
  const r = replay(t, { mode: "navigate", decide: ({ transcript }) => {
    const quote = transcript.includes("cuatro") ? "Para el horario, pulse cuatro." : transcript.trim();
    if (transcript.includes("minutos")) return { action: "found", quote };
    return { action: "press", keys: transcript.includes("cuatro") ? "4" : "3", quote };
  } });
  r.hear("Para repuestos, pulse tres.");
  await r.tick(1900);
  r.hear("Para repuestos, pulse tres.");
  await r.tick(3900);
  assert.deepEqual(r.frames, ["3"]);
  r.hear("Para el horario, pulse cuatro.", 4000);
  await r.tick(6000);
  r.hear("El próximo autobús llega en siete minutos.", 6100);
  await r.tick(8100);
  assert.deepEqual(r.frames, ["3", "4"]);
  assert.equal(await r.tick(8200), "hangup.menu_navigation_complete");
  assert.equal(r.events.find(({ evt }) => evt === "phone_menu.answer").answer, "El próximo autobús llega en siete minutos.");
});

test("navigation enforces the approved telephone sequence and quote", async (t) => {
  const sequence = "2025550123#";
  const first = "Introduzca su teléfono seguido de la tecla numeral.";
  const r = replay(t, { mode: "navigate", sequence, phoneNumber: true, decide: ({ transcript }) => {
    if (transcript.endsWith("bienvenida.")) return { action: "press", keys: sequence, quote: "Invented prompt" };
    if (transcript.endsWith("Reintente.")) return { action: "press", keys: "2025550124#", quote: first };
    return { action: "press", keys: sequence, quote: first };
  } });
  r.hear("Mensaje de bienvenida.");
  await r.tick(2000);
  r.hear(first + " Reintente.", 2100);
  await r.tick(4000);
  assert.deepEqual(r.frames, []);
  r.hear(" " + first, 4100);
  await r.tick(6000);
  r.hear(first, 6100);
  await r.tick(8000);
  assert.deepEqual(r.frames, [sequence]);
});

test("menu inspection outcomes require playback confirmation and a subsequent announcement", () => {
  const complete = { evt: "hangup.menu_inspection_complete" };
  const playback = { evt: "phone_menu.playback_mark" };
  assert.equal(menuInspectionOutcome([complete, playback]).outcome.successful, true);
  assert.equal(menuInspectionOutcome([complete]).outcome.status, "partial");
  assert.equal(menuInspectionOutcome([playback]).outcome.successful, false);
  const stale = { outcome: { source: "custom_status", status: "failed" } };
  assert.equal(inspectionAwareAnalysis({ analysis: stale, events: [complete, playback] }).outcome.status, "completed");
  assert.equal(inspectionAwareAnalysis({ analysis: stale, events: [] }), stale);
});
