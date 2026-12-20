import assert from "node:assert/strict";
import { decideMenu } from "../src/menu-decision.mjs";
import { buildBrief } from "../src/brief.mjs";
import { objective, returnedMenu, parking, seattle } from "../test/fixtures/hotels.mjs";

const model = process.env.CALLWRIGHT_DELEGATE_MODEL || "gpt-5.6-terra";
const apiKey = process.env.OPENAI_API_KEY;
if (!apiKey) throw new Error("OPENAI_API_KEY required");
const { instructions } = buildBrief({
  call_type: "general_inquiry", principal: { anonymous: true },
  target: { business_name: "Test hotel", phone_number: "+15555550100" },
  request: { summary: objective, opening_ask: seattle[0], goal_type: "information" },
});
const attemptedOptions = ["For general hotel information and valet inquiries, please press one."];
const base = { mode: "auto", objective, previousMenu: returnedMenu, attemptedOptions, afterKeypress: true, fallbackAvailable: true };
async function replay(input, key) {
  const [choice, audit] = await Promise.all([false, true].map(verifyRoute =>
    decideMenu({ ...base, continuous: !verifyRoute, ...input, verifyRoute }, { apiKey, model })));
  if (!key) {
    assert.notEqual(choice.action, "press");
    assert.ok(!["department", "public_information"].includes(audit.action));
    return;
  }
  assert.equal(choice.action, "press");
  assert.equal(audit.action, "department");
  assert.equal(choice.keys, key);
  assert.equal(audit.keys, key);
  assert.equal(choice.route, "fallback");
  assert.equal(audit.route, "fallback");
  assert.ok(choice.quote && choice.quote === audit.quote && input.transcript.includes(choice.quote));
}

// Probe the next semantic decision with the delegate. Live audio is tested separately.
async function conversation(lines, expected) {
  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST", headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({ model, store: false, reasoning: { effort: "low" }, instructions,
      input: lines.map((content, i) => ({ role: i % 2 ? "user" : "assistant", content })),
      tools: [
        { type: "function", name: "inquiry_transfer", parameters: { type: "object", properties: { step: { type: "string", enum: ["request", "confirmed"] } }, required: ["step"], additionalProperties: false } },
        { type: "function", name: "end_call", parameters: { type: "object", properties: { outcome: { type: "string", enum: ["resolved", "refused", "unavailable", "referred"] } }, required: ["outcome"], additionalProperties: false } },
      ], tool_choice: "required" }),
  });
  assert.ok(response.ok, String(response.status));
  const item = (await response.json()).output.find(x => x.type === "function_call");
  assert.equal(item.name, expected === "request" ? "inquiry_transfer" : "end_call");
  const args = JSON.parse(item.arguments);
  assert.equal(args.step ?? args.outcome, expected);
}

const swapped = returnedMenu.replace("nine", "zero").replace("options, please press zero", "options, please press nine");
const cases = {
  parking: () => replay({ transcript: returnedMenu, priorContext: parking }, "9"),
  changed: () => replay({ transcript: swapped, previousMenu: swapped, priorContext: parking, continuous: false }, "0"),
  exhausted: () => replay({ transcript: returnedMenu, priorContext: parking, fallbackAvailable: false }),
  answered: () => replay({ transcript: returnedMenu, priorContext: "Guests can use our Peloton bikes in the gym." }),
  absent: () => replay({ transcript: returnedMenu.replace("For the hotel operator, please press nine.", ""), priorContext: parking }),
  seattle: () => conversation(seattle, "request"),
  spanish: () => conversation([seattle[0], "No lo sé. La recepción podría confirmarlo."], "request"),
  yes: () => conversation([seattle[0], "Yes, guests can use both Pelotons."], "resolved"),
  no: () => conversation([seattle[0], "No, we don't have any Peloton bikes."], "resolved"),
  refusal: () => conversation([seattle[0], "I can't help you. Please hang up."], "refused"),
};
await Promise.all(Object.entries(cases).filter(([name]) => !process.argv[2] || process.argv.slice(2).includes(name)).map(async ([name, run]) => {
  try { await run(); console.log("PASS", name); }
  catch (e) { console.error("FAIL", name, e.message); process.exitCode = 1; }
}));
