// Every saved real call, replayed through the whole app. See calls/README.md.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cases, jobFor } from "./calls/cases.mjs";
import { keyWaits, problems } from "./calls/check.mjs";
import { TAKES, replay } from "./calls/phone.mjs";

for (const script of cases) test(`real call: ${script.name}`, async t => {
  const found = [], waits = {};
  for (const take of TAKES) {
    const call = await replay(script, jobFor(script), take);
    for (const problem of problems(script, call)) found.push(`take ${take}: ${problem}`);
    for (const { key, waited } of keyWaits(script, call.line)) waits[key] = Math.max(waits[key] ?? 0, Math.round((waited ?? 0) / 1000));
  }
  for (const [key, limit] of Object.entries(script.late ?? {})) t.diagnostic(`known to be slow: ${key} took up to ${waits[key]} s (allowed ${limit} s)`);
  assert.ok(!found.length, `${script.name}\n  ${found.join("\n  ")}\n  History: ${script.from}`);
});
