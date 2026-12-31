// Replays the saved calls and prints how each went. No network, no cost.
//   npm run calls                         this checkout
//   npm run calls -- berlin               only calls whose name matches
//   npm run calls -- --src ../old/twilio/src    the same calls on other code
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { src: { type: "string" } } });
if (values.src) process.env.CALLWRIGHT_SRC = values.src;
const { cases, jobFor } = await import("../test/calls/cases.mjs");
const { keyWaits, problems } = await import("../test/calls/check.mjs");
const { TAKES, replay } = await import("../test/calls/phone.mjs");

const wanted = new RegExp(positionals[0] ?? "", "i");
let failed = 0;
const chosen = cases.filter(({ name }) => wanted.test(name));
if (!chosen.length) {
  console.error(`No saved call matches "${positionals[0]}". The calls are:\n  ${cases.map(({ name }) => name).join("\n  ")}`);
  process.exit(1);
}
for (const script of chosen) {
  const found = new Map(), waits = [];
  for (const take of TAKES) {
    try {
      const call = await replay(script, jobFor(script), take);
      waits.push(keyWaits(script, call.line).map(({ key, waited }) => waited === undefined ? `${key} unheard` : `${key} in ${Math.round(waited / 1000)} s`).join(", "));
      for (const problem of problems(script, call)) found.set(problem, [...(found.get(problem) ?? []), take]);
    } catch (error) { found.set(error.message, [...(found.get(error.message) ?? []), take]); }
  }
  failed += found.size > 0;
  console.log(`${found.size ? "FAIL" : "ok  "} ${script.name}`);
  if (waits.some(Boolean)) console.log(`       keys: ${waits.join(" | ")}`);
  for (const [problem, takes] of found) console.log(`       take ${takes.join(", ")}: ${problem}`);
}
console.log(failed ? `${failed} of the saved calls went wrong.` : "Every saved call went right.");
process.exit(failed ? 1 : 0);
