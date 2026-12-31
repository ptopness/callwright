// Compares a replayed call with its expected outcome. Returns the problems in
// plain words, so a failed run reads like a report on a real call.
// A key should go out within this time of hearing its option in full.
const PRESS_WITHIN = 14;
const s = ms => `${(ms / 1000).toFixed(1)} s`;

// How long each key took, from the moment its option had been heard in full.
export function keyWaits(script, line) {
  return line.presses.flatMap(({ key, at, visit }) => {
    const option = visit.step.options?.find(o => o.key === key)?.text;
    const heard = option && line.optionHeardAt(visit.name, option);
    return option ? [{ key, option, waited: heard === undefined ? undefined : at - heard }] : [];
  });
}

export function problems(script, { line, ended, outcome: { outcome, analysis }, dials }) {
  const { expect } = script;
  const status = outcome?.status;
  const found = [];
  const at = ms => s(ms - line.startedAt);
  const pressed = line.presses.map(p => p.key).join(" ");
  if (pressed !== expect.keys.join(" ")) found.push(`pressed ${pressed || "nothing"}, expected ${expect.keys.join(" ") || "nothing"}`);

  for (const { key, waited, option } of keyWaits(script, line)) {
    const limit = script.late?.[key] ?? PRESS_WITHIN;
    if (waited === undefined || waited < 0) found.push(`pressed ${key} before hearing "${option}" in full`);
    if (waited > limit * 1000) found.push(`pressed ${key} ${s(waited)} after hearing "${option}", more than ${limit} s`);
  }

  const people = line.visits.filter(v => v.step.kind === "person");
  const person = people[0];
  const wordsTo = visit => line.heard.filter(w => w.visit === visit);
  if ((expect.openingWithin || expect.speaksWithin || expect.personHears || expect.rings) && !person) found.push("never reached a person");
  if (person) {
    const greeted = person.at + person.greetedAt;
    const words = wordsTo(person), whole = words.filter(w => w.whole), text = whole.map(w => w.text).join(" ");
    if (expect.openingWithin) {
      const [first] = person.step.replies;
      if (!first.to.test(text)) found.push(`the person never heard the whole opening. They heard: "${text}"`);
      else {
        const start = whole.findIndex((_, i) => first.to.test(whole.slice(i).map(w => w.text).join(" ")) && !first.to.test(whole.slice(i + 1).map(w => w.text).join(" ")));
        if (whole[start].at - greeted > expect.openingWithin * 1000) found.push(`the person waited ${s(whole[start].at - greeted)} for the opening, more than ${expect.openingWithin} s`);
      }
    }
    if (expect.speaksWithin) {
      const first = words.find(w => w.at >= person.at);
      if (!first || first.at - greeted > expect.speaksWithin * 1000) found.push(`the person waited ${first ? s(first.at - greeted) : "the whole call"} in silence, more than ${expect.speaksWithin} s`);
    }
    if (expect.personHears && !expect.personHears.test(text)) found.push(`the person should have heard ${expect.personHears}. They heard: "${text}"`);
    if (expect.rings) {
      const dial = dials[1];
      if (!dial) found.push("the owner's phone never rang");
      else if (dial.at < person.speaksAt) found.push(`the owner's phone rang ${s(person.speaksAt - dial.at)} before a person answered`);
      else if (dial.at - greeted > expect.rings * 1000) found.push(`the owner's phone rang ${s(dial.at - greeted)} after the greeting, more than ${expect.rings} s`);
    }
    for (const visit of people) {
      if (visit.gaveUp && !expect.rings && !expect.silent && !(visit.replies >= visit.step.replies.length)) found.push(`the person hung up at ${at(ended.at)} after waiting in silence`);
      const missed = visit.step.replies.length - (visit.replies ?? 0);
      if (missed > 0 && !visit.gaveUp && !expect.silent) found.push("the call ended before the person answered the question");
    }
  }
  const early = line.heard.filter(w => expect.silent || w.visit.step.kind !== "person");
  if ((expect.silent || expect.silentUntilPerson) && early.length) found.push(`spoke when it should stay silent: "${early.map(w => w.text).join(" ")}"`);

  if (expect.ends === "goodbye") {
    if (ended.by !== "callwright") found.push(`the ${ended.by} ended the call, not Callwright after its goodbye`);
    // Its last words have to reach the person before it hangs up.
    const last = people.at(-1), goodbye = last?.step.replies.at(-1)?.agent;
    const text = last ? wordsTo(last).filter(w => w.whole).map(w => w.text).join(" ") : "";
    if (goodbye && !text.endsWith(goodbye)) found.push(`the person never heard the whole goodbye. They heard: "${text}"`);
  }
  if (expect.holds && ended.at - line.startedAt < expect.holds * 1000) found.push(`the call ended after ${at(ended.at)}, before the hold was over`);
  if (expect.answer) {
    const answer = analysis?.recorded_answer ?? "";
    if (!expect.answer.test(answer)) found.push(`the answer should match ${expect.answer}. It was "${answer}"`);
    if (!["completed", "answered_unverified"].includes(status)) found.push(`the result was ${status}, although the call heard the answer`);
  }
  if (expect.closed) {
    const note = analysis?.callback_note ?? "";
    if (status !== "closed" || !expect.closed.test(note)) found.push(`should report the office closed, with a note matching ${expect.closed}. The result was ${status}, with the note "${note}"`);
  }
  return found;
}
