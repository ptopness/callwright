import { test } from "node:test";
import assert from "node:assert/strict";
import { createHangupWatcher, isGoodbye, isSubstantive } from "../src/hangup.mjs";

test("goodbye detection", () => {
  assert.ok(isGoodbye("Thank you so much! Have a great day."));
  assert.ok(isGoodbye("Bye."));
  assert.ok(!isGoodbye("I'm calling to check whether you're open this Sunday."));
});

test("pleasantries are not substantive; new info is", () => {
  assert.ok(!isSubstantive("Yep"));
  assert.ok(!isSubstantive(". Bye-bye"));
  assert.ok(!isSubstantive("You too, take care!"));
  assert.ok(isSubstantive("Wait, actually we close early on Sunday"));
});

// Replays attempt 4's ending: agent goodbye, callee "Yep", agent "Bye.", callee "Bye-bye".
test("hangs up after silence following the agent's goodbye, despite callee bye-bye", () => {
  const w = createHangupWatcher({ silenceMs: 5000 });
  w.onAgentAudio(0); w.onAgentText("Great, got it. Thank you so much! Have a great day.", 0);
  w.onUserText("Yep", 1500);
  w.onAgentAudio(2000); w.onAgentText("Bye.", 2000);
  w.onUserText(". Bye-bye", 3000);
  assert.equal(w.shouldHangUp(7000), false);   // only 4 s of silence
  assert.equal(w.shouldHangUp(8000), true);    // 5 s after the callee's bye-bye
  assert.equal(w.shouldHangUp(9000), false);   // fires once
});

test("a substantive reply after the goodbye cancels the hang-up", () => {
  const w = createHangupWatcher({ silenceMs: 5000 });
  w.onAgentAudio(0); w.onAgentText("Thanks, have a great day.", 0);
  w.onUserText("Oh wait, one more thing about parking", 1000);
  assert.equal(w.shouldHangUp(20000), false);
});

test("never hangs up on silence alone (holds are safe)", () => {
  const w = createHangupWatcher({ silenceMs: 5000 });
  w.onUserText("Please hold", 0);
  w.onAgentAudio(500); w.onAgentText("Of course, thank you.", 500);
  assert.equal(w.shouldHangUp(600000), false);
});

test("take care of something is not a goodbye, even when it arrives in pieces", () => {
  assert.ok(!isGoodbye("I can take care of that for you."));
  assert.ok(!isGoodbye("I'll take care  of\nthat for you."));
  assert.ok(isGoodbye("Take care of yourself."));
  assert.ok(isGoodbye("Thanks, take care!"));
  assert.ok(!isGoodbye("Have a great day. Actually, what time do you close?"));
  const w = createHangupWatcher({ silenceMs: 5000 });
  w.onAgentAudio(0);
  w.onAgentText("Sure, I'll take care", 0);
  w.onAgentText(" of that. One moment.", 200);
  assert.equal(w.shouldHangUp(20000), false);
});

// From the made-up German calls of 2026-12-30: the hotel's reply kept the line open until the time limit.
test("German sign-offs end the call; German corrections keep it open", () => {
  for (const reply of [
    "Alles klar. Kein Problem. Auf Wiederhören. Schönen Tag noch", "In Ordnung. Danke Ihnen, auf Wiederhören",
    "Gerne, schönen Abend noch", "Vielen Dank, das wünsche ich Ihnen auch", "Keine Ursache, bis dann!",
    "Ist gut. Ihnen auch einen schönen Tag noch, tschüss",
  ]) assert.ok(!isSubstantive(reply), reply);
  for (const reply of [
    "Moment, da ist noch was", "Kein Zimmer mehr frei", "Nein, das geht nicht", "Nicht gut", "Das ist nicht in Ordnung",
    "Soll ich Ihnen das reservieren?", "Schönen Tag noch. Ach, wir haben doch geschlossen", "Noch eine Frage",
  ]) assert.ok(isSubstantive(reply), reply);
  const w = createHangupWatcher({ silenceMs: 5000 });
  w.onAgentAudio(0); w.onAgentText("Vielen Dank für Ihre Hilfe. Auf Wiederhören.", 0);
  w.onUserText("Alles klar. Kein Problem. ", 1000);
  w.onUserText("Auf Wiederhören. Schönen Tag noch", 2500);
  assert.equal(w.shouldHangUp(7000), false);
  assert.equal(w.shouldHangUp(7500), true);
});

test("an 'excellent day' is a goodbye in Spanish and French", () => {
  assert.ok(isGoodbye("Perfecto, muchas gracias. Que tenga un excelente día."));
  assert.ok(isGoodbye("Merci beaucoup, excellente journée !"));
});

test("French, Spanish and Italian: courtesies end the call, refusals and corrections don't", () => {
  for (const bye of ["Merci beaucoup, bon après-midi !", "Merci, bonne fin d'après-midi.", "Muchas gracias, buenas noches.", "Gracias. Muy buenas tardes."]) assert.ok(isGoodbye(bye), bye);
  for (const open of ["Buenas noches", "Bonjour", "Gracias, buenas tardes. ¿Tienen mesa?"]) assert.ok(!isGoodbye(open), open);
  for (const reply of [
    "Merci à vous, au revoir", "No es nada, adiós", "Non merci, au revoir", "Non, c'est tout, merci", "C'est moi qui vous remercie, au revoir",
    "Merci, c'est moi.", "Non, bonne soirée madame", "No, gracias", "No worries, bye", "Non c'è di che, buona serata", "Nein, danke",
    "Non c'è problema, arrivederci", "Bon après-midi", "No hay de qué, buenas noches",
    "Je vous souhaite une bonne journée", "Pas de soucis, au revoir", "Avec plaisir, bonne soirée", "No pasa nada, adiós", "No se preocupe, hasta luego",
  ]) assert.ok(!isSubstantive(reply), reply);
  for (const reply of [
    "Non, demain", "No, mañana", "Nein, morgen", "Non, domani", "C'est moi, Marie", "Non autorizzo", "Non rientra", "Non va bene",
    "No está bien", "C'est pas bon", "Non, 21", "No me va bien", "No nos va", "Non, je ne vous souhaite pas ça",
  ]) assert.ok(isSubstantive(reply), reply);
  for (const [bye, refusal] of [["Grazie, arrivederci.", "Non autorizzo"], ["Merci, au revoir.", "Non, demain"], ["Gracias, adiós.", "No, mañana"], ["Gracias, adiós.", "No me va bien"]]) {
    const w = createHangupWatcher({ silenceMs: 5000 });
    w.onAgentAudio(0); w.onAgentText(bye, 0); w.onUserText(refusal, 1000);
    assert.equal(w.shouldHangUp(30000), false, refusal);
  }
});

test("closings count only as whole clauses, and a 'no' keeps its courtesies in every language", () => {
  for (const reply of [
    "No, you're welcome", "No, that's all, bye", "No. No worries, bye", "Non, rien, merci", "Nein, nichts, danke", "No, nada, gracias",
    "È tutto, grazie", "Das ist alles, danke", "Das ist in Ordnung, danke", "C'est bon, merci", "C'est tout merci au revoir", "Eso es todo, gracias",
    "De acuerdo, gracias a usted, adiós", "In Ordnung. Danke Ihnen, auf Wiederhören", "No, no, gracias", "Non non, merci",
  ]) assert.ok(!isSubstantive(reply), reply);
  for (const reply of [
    "No, you're wrong", "No, tomorrow", "No, no, mañana", "Non, non, demain", "No, no mañana", "Non è tutto", "Das ist alles falsch", "No estoy de acuerdo",
    "Das ist nicht in Ordnung", "C'est bon pour demain", "No es todo",
  ]) assert.ok(isSubstantive(reply), reply);
});

test("a forgotten goodbye does not end the call, and a later one still does", () => {
  const w = createHangupWatcher({ silenceMs: 5000 });
  w.onAgentText("Thanks, goodbye!", 0);
  w.onAgentAudio(0);
  w.forget();
  w.onUserText("Hola", 1000);
  assert.equal(w.shouldHangUp(20000), false);
  w.onAgentText("Adiós.", 21000);
  assert.equal(w.shouldHangUp(27000), true);
});
