import { test } from "node:test";
import assert from "node:assert/strict";
import { scenarios } from "../practice-line/scenarios.mjs";
import { handle, ringTone } from "../practice-line/worker.mjs";

const KEY = "practice-key-not-real";
const CALLER = "+15550001111";
const environment = (SCENARIO, extra) => ({ KEY, CALLERS: `+15550002222, ${CALLER}`, SCENARIO, ...extra });

async function post(path, fields, env, log = []) {
  const request = new Request(`https://practice.example.test${path}`, { method: "POST", body: new URLSearchParams({ CallSid: "CA1", From: CALLER, ...fields }) });
  const response = await handle(request, env, entry => log.push(entry));
  return { status: response.status, body: await response.text() };
}

const spoken = body => [...body.matchAll(/<Say[^>]*>([^<]*)<\/Say>/g)].map(m => m[1]).join(" ");

// Follow Twilio's side of a call. `onMenu` gives the key for each menu heard, `say` the reply to a person.
async function call(name, onMenu, { say = "Does your gym have a Peloton bike?", limit = 40 } = {}) {
  const env = environment(name), log = [];
  let { body } = await post(`/${KEY}/start`, {}, env, log), heard = "";
  for (let i = 0; i < limit; i++) {
    heard += ` ${spoken(body)}`;
    if (body.includes("<Hangup/>")) return { heard, log, ended: true };
    const next = body.match(/action="([^"]+)"|<Redirect>([^<]+)/);
    const fields = body.includes('input="dtmf"') ? { Digits: onMenu() ?? "" } : body.includes('input="speech"') ? { SpeechResult: say } : {};
    ({ body } = await post(next[1] ?? next[2], fields, env, log));
  }
  return { heard, log, ended: false };
}

for (const [name, scenario] of Object.entries(scenarios)) {
  test(`${name}: every step leads somewhere and can be reached`, () => {
    const reached = new Set([scenario.start]);
    for (const step of reached) {
      if (step === "hangup") continue;
      const s = scenario.steps[step];
      assert.ok(s, `missing step ${step}`);
      assert.ok(s.then, `${step} has no next step`);
      if (s.reply) assert.ok(s.silence, `${step} has no silence step`);
      if (s.keys) assert.ok(s.wait >= 1);
      for (const to of [s.then, s.silence, ...Object.values(s.keys ?? {})]) if (to) reached.add(to);
    }
    reached.delete("hangup");
    assert.deepEqual([...reached].sort(), Object.keys(scenario.steps).sort());
  });
}

const press = keys => { const left = [...keys]; return () => left.shift(); };
const steps = "records dot example dot org forward slash patients";

test("the right keys reach the recorded steps and then a person", async () => {
  const { heard, log, ended } = await call("records-open", press("59111"));
  assert.ok(ended);
  assert.ok(heard.indexOf(steps) < heard.indexOf("this is Sam"));
  assert.equal(log.filter(e => e.digit).map(e => e.digit).join(""), "59111");
});

test("the closed line gives its hours in full, with no steps", async () => {
  const { heard, ended } = await call("records-closed", press("59111"));
  assert.ok(ended);
  assert.match(heard, /now closed.*three thirty P\.M\. Central Standard Time.*leave a voicemail.*unavailable.*Goodbye/);
  assert.ok(!heard.includes(steps));
});

test("the steps can follow the closed notice", async () => {
  const { heard } = await call("records-closed-steps", press("59111"));
  assert.ok(heard.indexOf("now closed") < heard.indexOf(steps));
});

test("a missed offer needs a second lap", async () => {
  // The dead offer hears nothing, so the press of 1 during it never arrives.
  const { heard, ended } = await call("records-missed-offer", press("59" + "9111"));
  assert.ok(ended);
  assert.equal(heard.split("To transfer your call to Pinebrook").length - 1, 2);
  assert.ok(heard.includes(steps));
});

test("an offer left alone expires and returns to the menu", async () => {
  const keys = ["5", "9", undefined, "9", "1", "1", "1"];
  const { heard, log } = await call("records-open", () => keys.shift());
  assert.ok(heard.includes(steps));
  assert.ok(log.some(e => e.from === "offer" && !e.digit && e.step === "departments"));
});

test("the holiday notice leads to a menu that works", async () => {
  const { heard } = await call("holiday-menu", press("2"), { limit: 5 });
  assert.match(heard, /closed today for the holiday.*For our regular hours.*nine A\.M\. to eight P\.M\./);
});

test("a person answers, and gives up on silence", async () => {
  assert.match((await call("person-after-menu", press("3"))).heard, /this is Dana.*two Peloton bikes.*Bye now/);
  const silent = await call("person-after-menu", press("0"), { say: "" });
  assert.match(silent.heard, /this is Dana.*Is anyone there/);
  assert.ok(!silent.heard.includes("Peloton"));
});

test("a key the menu didn't offer plays it again", async () => {
  const { log } = await call("holiday-menu", press("72"), { limit: 5 });
  assert.deepEqual(log.filter(e => e.digit).map(e => [e.digit, e.step]), [["7", "menu"], ["2", "hours"]]);
});

test("strangers, wrong keys and unset scenarios get no menu", async () => {
  const env = environment("records-open");
  assert.match((await post(`/${KEY}/start`, { From: "+15559998888" }, env)).body, /<Reject\/>/);
  assert.match((await post(`/${KEY}/start`, {}, environment("records-open", { CALLERS: undefined }))).body, /<Reject\/>/);
  assert.equal((await post("/wrong/start", {}, env)).status, 404);
  assert.equal((await post("/undefined/start", {}, { ...env, KEY: undefined })).status, 404);
  assert.equal((await post(`/${KEY}/at/records-open/toString`, {}, env)).status, 404);
  assert.match((await post(`/${KEY}/start`, {}, environment("toString"))).body, /No practice scenario/);
});

test("a hangup is logged with its length", async () => {
  const log = [];
  assert.equal((await post(`/${KEY}/status`, { CallStatus: "completed", CallDuration: "172" }, environment("records-open"), log)).status, 204);
  assert.deepEqual([log[0].event, log[0].seconds], ["ended", 172]);
});

test("the ring tone is a six-second WAV", () => {
  const bytes = Buffer.from(ringTone());
  assert.equal(bytes.toString("latin1", 0, 4), "RIFF");
  assert.equal(bytes.length, 44 + 8000 * 6 * 2);
});
