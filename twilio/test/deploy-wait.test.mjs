import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import test from "node:test";
import { promisify } from "node:util";
import Fastify from "fastify";
import { registerLiveCallRoute } from "../src/live-call.mjs";
import { PROBE, readState, waitForCalls } from "../../.github/scripts/wait-for-calls.mjs";

const run = promisify(execFile);
const MINUTE = 60_000;

async function wait(states) {
  let clock = 0, reads = 0;
  const logs = [];
  const deployed = await waitForCalls({
    read: async () => states[Math.min(reads++, states.length - 1)],
    now: () => clock, sleep: async (ms) => { clock += ms; }, log: (line) => logs.push(line),
  });
  return { deployed, minutes: clock / MINUTE, last: logs.at(-1) };
}

test("a deploy goes ahead at once when no call can be live", async () => {
  for (const state of ["idle", "old", "down"]) {
    const { deployed, minutes } = await wait([state]);
    assert.deepEqual([deployed, minutes], [true, 0], state);
  }
});

test("a deploy waits for the call to end, and one failed check does not count as an ending", async () => {
  const { deployed, minutes } = await wait(["busy", "unknown", "busy", "idle"]);
  assert.deepEqual([deployed, minutes], [true, 3]);
});

test("a deploy gives up after 30 minutes of a live call, or five checks without an answer", async () => {
  const busy = await wait(["busy"]);
  assert.deepEqual([busy.deployed, busy.minutes], [false, 30]);
  assert.match(busy.last, /^::error::Not deployed: a call is still live/);
  // Slow checks must not cost the last one, made at the full 30 minutes.
  let clock = 0, reads = 0;
  assert.equal(await waitForCalls({ now: () => clock, sleep: async (ms) => { clock += ms; }, log() {},
    read: async () => { reads++; const idle = clock >= 29.75 * MINUTE; clock += 1000; return idle ? "idle" : "busy"; } }), true);
  assert.equal(reads, 31);
  const unknown = await wait(["unknown"]);
  assert.deepEqual([unknown.deployed, unknown.minutes], [false, 4]);
  assert.match(unknown.last, /could not tell/);
});

test("the state comes from every running machine, and an unreadable one is never idle", async () => {
  const fly = (machines, answers) => async (_machine, command, id) =>
    command === "list" ? JSON.stringify(machines) : answers[id] ?? Promise.reject(Error("unauthorized"));
  const up = (id) => ({ id, state: "started" });
  assert.equal(await readState("app", fly([up("a")], { a: "live_call=idle\n" })), "idle");
  assert.equal(await readState("app", fly([up("a"), up("b")], { a: "live_call=idle", b: "live_call=busy" })), "busy");
  assert.equal(await readState("app", fly([up("a")], { a: "live_call=unknown" })), "unknown");
  assert.equal(await readState("app", fly([up("a")], {})), "unknown");
  assert.equal(await readState("app", fly([up("a"), up("b")], { a: "live_call=busy" })), "busy", "one failed check hides no call");
  assert.equal(await readState("app", fly([{ id: "a", state: "stopped" }], {})), "down");
  assert.equal(await readState("app", async () => "not json"), "unknown");
});

test("the command run on the machine reads the app's real answer", async (t) => {
  const probe = async (port) => (await run("sh", ["-c", PROBE], { env: { ...process.env, PORT: String(port) } })).stdout.trim();
  let live = true;
  const app = Fastify();
  t.after(() => app.close());
  registerLiveCallRoute(app, { hasLiveCall: () => live });
  await app.listen({ port: 0, host: "0.0.0.0" });
  const { port } = app.server.address();
  assert.equal(await probe(port), "live_call=busy");
  live = false;
  assert.equal(await probe(port), "live_call=idle");
  await app.close();
  assert.equal(await probe(port), "live_call=down");

  let status = 404;
  const other = createServer((_req, res) => { res.statusCode = status; res.end(); });
  t.after(() => other.close());
  await new Promise((resolve) => other.listen(0, resolve));
  assert.equal(await probe(other.address().port), "live_call=old");
  status = 500;
  assert.equal(await probe(other.address().port), "live_call=unknown");
});

test("nobody outside the machine can see whether a call is live", async () => {
  const app = Fastify();
  registerLiveCallRoute(app, { hasLiveCall: () => true });
  const get = (options) => app.inject({ url: "/live-call", ...options, headers: { host: "127.0.0.1:8080", ...options.headers } });
  assert.deepEqual((await get({ remoteAddress: "127.0.0.1" })).json(), { live: true });
  for (const options of [{ remoteAddress: "172.19.0.1" },
    { remoteAddress: "127.0.0.1", headers: { "fly-client-ip": "203.0.113.5" } },
    { remoteAddress: "127.0.0.1", headers: { "x-real-ip": "203.0.113.5" } },
    { remoteAddress: "127.0.0.1", headers: { host: "app.example" } }]) {
    const res = await get(options);
    assert.deepEqual([res.statusCode, res.body], [403, ""]);
  }
});
