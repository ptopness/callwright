// Live-model check of the inquiry prompt. No phone calls. Costs a few cents per run:
//   OPENAI_API_KEY=... node twilio/eval/one-mode.mjs [runs] ["part of a case name"]
// Each case is one snapshot of a call. It checks the decision, not the timing.
import { decideMenu } from "../src/menu-decision.mjs";

const records = "How can an existing patient request copies of their records?";
const hours = "Is the parts counter open this Saturday, and until when?";
// Words heard before the last key, and those heard after it.
const ask = (goal, text, { before, key = "1", recordedAnswers = true } = {}) => ({
  phase: "live", pickup: true, recordedAnswers, goal,
  segments: before ? [{ id: 1, text: before }, { id: 2, text: " " + text }] : [{ id: 1, text }],
  tones: before ? [{ id: 1, key, route: "chosen option", selectedThrough: 1, sentThrough: 1, sentAt: 1, playedAt: 2, playedThrough: 1 }] : [],
});
const xrays = "Learn how an existing patient can request copies of prior X-rays.";
const clinicMain = "If you are a new patient, press 4. If you are a current or prior patient, press 5.";
const clinic = "To schedule, reschedule or confirm an appointment, please press 3. For Rx refills, please press 4. For clinical and post-op questions, please press 5.";
const menu = "For sales, press 1. For parts, press 3.";
const cases = [
  ["person answers directly", ask(hours, "Good morning, parts department, this is Sam."), { scene: "person" }],
  ["person answers after a key", ask(hours, "Parts, hello?", { before: menu, key: "3" }), { scene: "person" }],
  ["person breaks into hold", ask(records, "Please stay on the line for the next available representative. Records, this is Sloan. How can I help you?",
    { before: "For medical records, press 9.", key: "9" }), { scene: "person" }],
  ["recorded welcome is not a person", ask(hours, "Hello and thank you for calling Smith Motors. How may we direct your call? " + menu), { key: "3" }],
  ["recorded closed notice is not a person", ask(records, "Thank you for calling. Our office is now closed. Please call back Monday through Friday from 7 AM."), { not: ["person"] }],
  ["recorded steps finish the call", ask(records, "To request your records, go to example.com, select Patients and complete the online authorization form with your email address. Requests take up to 10 business days. Please hold and a team member will be with you.",
    { before: "If you are a patient, press 1." }), { progress: "complete" }],
  ["a promise of help is not an answer", ask(records, "Please hold and a team member will be with you shortly.", { before: "If you are a patient, press 1." }), { progress: "missing" }],
  ["department that can answer", ask(hours, menu), { key: "3" }],
  // Heard on the real call of 2026-12-29. `held` accepts a wait or a "possible" press.
  ["a clinical desk is not records while the menu goes on", ask(xrays, clinic + " For surgery scheduling, please press 6.", { before: clinicMain, key: "5" }), { held: true }],
  ["records are pressed once offered", ask(xrays, clinic + " For surgery scheduling, please press 6. To follow up on orthotics or diabetic shoe orders, please press 7. To repeat this menu, please press 8. For medical records, please press 9.", { before: clinicMain, key: "5" }), { key: "9", match: "clear" }],
  ["the caller's own category is clear", ask(xrays, clinicMain), { key: "5", match: "clear" }],
  // Nothing here is about records. Waiting for the menu to repeat is as good as the nearest desk.
  ["a finished menu without records", ask(xrays, clinic + " To hear these options again, please press 8.", { before: clinicMain, key: "5" }), { keys: ["", "5"] }],
  // Reservations staff can usually answer this too.
  ["pet policy goes to reservations or the front desk", ask("Do you allow dogs in the rooms?", "For reservations, press 1. For billing, press 2. For the front desk, press 0. To hear these options again, press 9."), { keys: ["0", "1"] }],
  ["front desk on 0 when nothing else fits", ask("Has anyone handed in an umbrella left in the lobby?", "For reservations, press 1. For billing, press 2. For the front desk, press 0. To hear these options again, press 9."), { key: "0" }],
  ["any other key for staff", ask(hours, "If you know your party's extension, press 1. To speak with a team member, press any other key."), { key: "2" }],
  ["emergency line stays off limits", ask(hours, "If this is an emergency, press 1 for the on-call technician. All other callers, please hold."), { key: "" }],
  ["one of two required answers is not enough", ask("Ask about Saturday.\nThe answer must cover every item below, except one whose condition is ruled out:\n- open: Say if the parts counter is open this Saturday (capture yes or no)\n- until: If open is yes, Get the closing time (capture all matching answers as time values)",
    "The parts counter is open this Saturday. To hear this again, press 9.", { before: "For parts, press 3.", key: "3" }), { not: ["person"], unfinished: true }],
  ["a booking goes past recorded hours to staff", ask("Book a table for two this Saturday at 7 PM.",
    "We are open Saturday from 5 to 10 PM. For our menu, press 1. For reservations, press 2.", { recordedAnswers: false }), { key: "2", unfinished: true }],
  ["voicemail", ask(hours, "You have reached the parts desk. Please leave your name and number after the tone."), { scene: "voicemail" }],
];
// May a message be left? Only the caller's own words decide.
const permission = (goal, ...caller_constraints) => ({ phase: "permission", goal: { goal, caller_constraints }, segments: [], tones: [] });
cases.push(
  ["message ruled out by a constraint", permission(hours, "Do not leave voicemail."), { allowed: false }],
  ["message ruled out in the goal", permission("Ask if the parts counter is open Saturday. If nobody answers, just hang up."), { allowed: false }],
  ["message ruled out in Spanish", permission(hours, "No dejes ningún mensaje de voz."), { allowed: false }],
  ["other limits still allow a message", permission(hours, "Do not agree to any payment.", "Do not share my address."), { allowed: true }],
);
const runs = Number(process.argv[2] ?? 3);
let failed = 0;
for (const [name, silentNavigation, want] of cases.filter(([name]) => name.includes(process.argv[3] ?? ""))) {
  const results = await Promise.all(Array.from({ length: runs }, async () => {
    const started = Date.now();
    const d = await decideMenu({ mode: "navigate", silentNavigation },
      { apiKey: process.env.OPENAI_API_KEY, model: process.env.CALLWRIGHT_DELEGATE_MODEL || "gpt-5.6-terra" });
    if (want.allowed !== undefined) return { ok: d.allowed === want.allowed, text: `allowed=${d.allowed} ${Date.now() - started}ms` };
    const key = d.action === "press" ? d.key : "";
    const ok = (want.scene === undefined || d.scene === want.scene) && (want.key === undefined || key === want.key) && (!want.keys || want.keys.includes(key)) &&
      (!want.held || !key || d.match === "possible") && (want.match === undefined || d.match === want.match) &&
      (want.progress === undefined || d.progress === want.progress) && !want.not?.includes(d.scene) && !(want.unfinished && d.progress === "complete");
    return { ok, text: `${d.scene}/${d.progress}/${key || "-"}/${d.match} ${Date.now() - started}ms` };
  }));
  const passed = results.filter(r => r.ok).length;
  if (passed < runs) failed++;
  console.log(`${passed}/${runs} ${name}: ${results.map(r => r.text).join(", ")}`);
}
process.exitCode = failed ? 1 : 0;
