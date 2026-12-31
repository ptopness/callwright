import assert from "node:assert/strict";
import test from "node:test";
import { menuLanguageRule } from "../src/brief.mjs";
import { menuObjectives } from "../src/menu-inspection.mjs";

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
