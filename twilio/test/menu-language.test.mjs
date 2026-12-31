import assert from "node:assert/strict";
import test from "node:test";
import { menuLanguageRule } from "../src/brief.mjs";
import { menuObjectives } from "../src/menu-inspection.mjs";
import { decideMenu } from "../src/menu-decision.mjs";

test("the menu reader is told which language to choose", () => {
  const request = { summary: "Ask about the gym." };
  assert.equal(menuLanguageRule("fr"), "If a phone menu offers a choice of language, choose French.");
  const french = menuObjectives({ request, constraints: ["No booking.", menuLanguageRule("fr")] });
  assert.match(french.objective, /choose French\.$/);
  assert.deepEqual(french.silentObjective.caller_constraints, ["No booking.", menuLanguageRule("fr")]);
  // English calls read exactly what they read before.
  for (const speak of [null, undefined, "en"]) {
    assert.deepEqual(menuObjectives({ request, constraints: [menuLanguageRule(speak)] }), menuObjectives({ request }));
  }
});

test("the menu rules allow the call's language as a first step, and are unchanged in English", async () => {
  const policy = async callLanguage => {
    let body;
    await decideMenu({ callLanguage, mode: "auto", objective: "Ask about the gym.", transcript: "Pour continuer en français, tapez 1. To continue in English, press 2." }, {
      model: "test", fetchImpl: async (_, opts) => { body = JSON.parse(opts.body); return { ok: true, json: () => ({ output_text: '{"action":"wait"}' }) }; },
    });
    return body.input[0].content;
  };
  assert.match(await policy("French"), /option for French is a relevant direct route/);
  assert.doesNotMatch(await policy(undefined), /held in|direct route, even though/);
});
