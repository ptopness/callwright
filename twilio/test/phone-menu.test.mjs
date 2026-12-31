import { test } from "node:test";
import assert from "node:assert/strict";
import { findPromptDigit, queuedKeypadTones, validInspectionRoute } from "../src/phone-menu.mjs";

test("an approved echo-test key is sent only after the complete exact prompt", () => {
  const prompt = "Press any key on your keypad and you will hear it played back";
  assert.equal(findPromptDigit(`You are now entering the DTMF echo test. ${prompt}.`, prompt, "1"), "1");
  assert.equal(findPromptDigit(prompt, prompt, "1"), null);
  assert.equal(findPromptDigit(`${prompt} for emergency dispatch.`, prompt, "1"), null);
  assert.equal(findPromptDigit(`Do not press a key. ${prompt}.`, prompt, "1"), null);
  assert.equal(findPromptDigit(`${prompt}.`, prompt, "123"), null);
  const echoLine = { waitForEchoLineEnd: true };
  assert.equal(findPromptDigit(`${prompt}. Press the star key to hear this menu again.`, prompt, "1", echoLine), null);
  assert.equal(findPromptDigit(`${prompt}. Press the star key to hear this menu again. Press the hash key to end the call`, prompt, "1", echoLine), "1");
});

test("counts queued keypad sends in both current and historical records", () => {
  assert.equal(queuedKeypadTones([
    { evt: "tool.press_digit", sent: false },
    { evt: "tool.press_digit", queued: true },
    { evt: "phone_menu.tone_queued" },
    { evt: "phone_menu.tone_failed" },
  ]), 2);
});

test("a replay is recognized without any punctuation, and unseen words still break it", async () => {
  const { sameMenuReplay } = await import("../src/phone-menu.mjs");
  const pass = "thank you for calling the store for hours press 1 for staff press any other key ";
  const snapshot = pass + "thank you for calling the store for hours";
  assert.equal(sameMenuReplay(snapshot, snapshot + " press 1 for staff"), true);
  assert.equal(sameMenuReplay(snapshot, snapshot + " press 2 for staff"), false);
  assert.equal(sameMenuReplay(snapshot, snapshot + " are closed"), false);
  assert.equal(sameMenuReplay(pass, pass + "thank you"), false);
});

test("an option read twice does not count as the menu restarting", async () => {
  const { menuRestarted } = await import("../src/phone-menu.mjs");
  const staff = " to speak with our friendly store staff today please press any other key";
  assert.equal(menuRestarted("for hours press 1" + staff + staff, "press any other key"), false);
  assert.equal(menuRestarted("for hours press 1" + staff + " for hours press 1" + staff, "press any other key"), true);
  for (const stop of ["", "."]) {
    const menu = " For hours press 1" + stop + staff + stop;
    assert.equal(menuRestarted("For Spanish press 9" + stop + menu + menu, "press any other key"), true);
  }
});

test("a shared option prefix is not a menu restart", async () => {
  const { menuRestarted } = await import("../src/phone-menu.mjs");
  const staff = "To speak with one of our team members, press any other key";
  for (const stop of [". ", " "]) {
    const menu = "Thank you for calling the store" + stop + "For hours press 1" + stop + staff + stop;
    assert.equal(menuRestarted(menu, staff), false);
    assert.equal(menuRestarted(menu + "To speak with one of our", staff), false);
    assert.equal(menuRestarted(menu + "Thank you for", staff), false);
    assert.equal(menuRestarted(menu + "Thank you for calling the store" + stop + "For", staff), true);
  }
});

test("a quote must include its own key instruction", async () => {
  const { quotesKey } = await import("../src/phone-menu.mjs");
  for (const [text, quote, expected] of [
    ["For service, press four or hold", "For service, press", false],
    ["For service, press the number four or hold", "For service, press the", false],
    ["Para repuestos, marque tres o espere", "Para repuestos, marque", false],
    ["Pour le service, tapez quatre ou patientez", "Pour le service, tapez", false],
    ["Pour le service, tapez 4 ou patientez", "Pour le service, tapez 4", true],
    ["Per il servizio, prema il tasto quattro o attenda", "Per il servizio, prema il tasto quattro", true],
    ["Pour le service, faites le quatre ou patientez", "Pour le service, faites le quatre", true],
    ["For Terminal 2 information please press four or hold", "For Terminal 2 information", false],
    ["For service, press or say four", "For service, press or say", false],
    ["Para hablar con nosotros, marque cualquier otra tecla", "Para hablar con nosotros, marque cualquier otra tecla", true],
    ["For service, press 4 or hold", "For service, press 4", true],
    ["For service please press four", "For service", false],
    ["For service press four for sales press five", "For service press four", true],
    ["Press four for service press five for sales", "Press four for service", true],
    ["To reach our staff, press any other key You have not", "To reach our staff, press any other key", true],
  ]) {
    const start = text.indexOf(quote);
    assert.equal(quotesKey(text, start, start + quote.length), expected, quote);
  }
});

test("a first option waits for a full replay before it counts as a restart", async () => {
  const { menuRestarted } = await import("../src/phone-menu.mjs");
  const staff = "For our friendly staff, press any other key";
  for (const stop of [". ", " "]) {
    const menu = staff + stop + "For our opening hours, press 1" + stop;
    assert.equal(menuRestarted(menu + staff + stop, staff), false);
    assert.equal(menuRestarted(menu + menu, staff), true);
  }
});

test("a menu that takes speech or keys repeats as a whole, whatever part was quoted", async () => {
  const { menuReplay } = await import("../src/phone-menu.mjs");
  for (const [one, two] of [
    ["for sales press or say one", "for service press or say two"],
    ["para ventas oprima o diga uno", "para servicio oprima o diga dos"],
  ]) {
    const menu = one + " " + two;
    for (const quotes of [[one], [menu], [one, menu]]) assert.equal(menuReplay(menu + " " + menu, quotes)?.complete, true);
    assert.equal(menuReplay(menu + " " + two + " " + two, [two]), undefined);
  }
});

test("an exact inspection doesn't take French or Italian, which its safety words don't cover", () => {
  for (const [quote, key] of [["Pour les urgences, tapez un.", "1"], ["Per emergenze, prema due.", "2"],
    ["Pour les réservations, appuyez sur le 3.", "3"], ["Per informazioni, digiti 4.", "4"], ["Pour les urgences, marque trois.", "3"]]) {
    assert.equal(validInspectionRoute(quote, key), false, quote);
  }
  assert.equal(validInspectionRoute("Für Reservierungen, wählen Sie drei.", "3"), true);
});
