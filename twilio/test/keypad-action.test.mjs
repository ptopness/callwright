import assert from "node:assert/strict";
import test from "node:test";
import { createKeypadAction, sendKeypadFrame } from "../src/keypad-action.mjs";

test("keypad frames require a new prompt and a unique tool action", async () => {
  const frames = [];
  const socket = {
    send(frame, callback) {
      frames.push(JSON.parse(frame));
      callback();
    },
  };
  let id = "early";
  const action = createKeypadAction({
    getActionId: () => id,
    send: (keys) => new Promise((resolve, reject) => {
      sendKeypadFrame(socket, "simulated-stream", keys, (error) => error ? reject(error) : resolve());
    }),
  });
  const press = (keys) => action.tool.implementation({ keys });
  assert.equal((await press("1")).status, "wait_for_next_prompt");
  action.openPrompt();
  assert.equal((await press("1")).status, "duplicate_or_missing_action");
  id = "first";
  assert.equal((await press("1")).status, "queued");
  id = "second";
  assert.equal((await press("3")).status, "wait_for_next_prompt");
  action.openPrompt();
  id = "first";
  assert.equal((await press("1")).status, "duplicate_or_missing_action");
  id = "third";
  assert.equal((await press("3")).status, "queued");
  assert.deepEqual(frames, ["1", "3"].map((digits) => ({
    event: "dtmf", streamSid: "simulated-stream", dtmf: { digits },
  })));
});

test("multi-digit keypad action requires an exact approved sequence", async () => {
  const sent = [];
  let id = 0;
  const action = createKeypadAction({
    approvedSequence: "2025550123#",
    getActionId: () => String(++id),
    send: async (keys) => { sent.push(keys); },
  });
  action.openPrompt();
  for (const keys of ["2025550123", "2025550124#", "WWWW1", "", 1]) {
    assert.equal((await action.tool.implementation({ keys })).status, "key_sequence_not_authorized");
  }
  assert.equal((await action.tool.implementation({ keys: "2025550123#" })).status, "queued");
  assert.deepEqual(sent, ["2025550123#"]);
});

test("automatic keypad permits one decimal action in its original window only", async () => {
  const { createKeypadSender } = await import("../src/keypad-action.mjs");
  const frames = [];
  let ack;
  const socket = { OPEN: 1, readyState: 1, send(raw, cb) { frames.push(JSON.parse(raw).dtmf.digits); ack = cb; } };
  const sender = createKeypadSender({ current: () => ({ socket, streamSid: "test" }), automatic: true });
  const old = sender.open();
  const send = sender.open();
  assert.equal(await old("0"), "stale");
  for (const key of ["*", "#", "12", "", 0]) assert.equal(await send(key), "invalid_key");
  const queued = send("0");
  assert.equal(await send("0"), "stale");
  assert.equal(await sender.open()("1"), "stale");
  assert.equal(sender.sending, true);
  ack();
  assert.equal(await queued, "queued");
  assert.equal(sender.sending, false);
  const next = sender.open()("0");
  sender.disconnect();
  ack();
  assert.equal(await next, "send_unconfirmed");
  assert.equal(await sender.open()("0"), "stale");
  assert.deepEqual(frames, ["0", "0"]);
});
