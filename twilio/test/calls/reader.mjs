// Stands in for the text model that reads the recording and picks keys. Its
// answers are the choices saved with the case. It can only act on words that are
// in the request, so it says nothing before the line has said it, and it takes as
// long to answer as the real one did.
//
// It works from what the words mean, never from what Callwright should do with
// them, so the case and not this file decides what is right.

// Milliseconds the real checks took on the saved calls.
const LATENCY = {
  main: [1650, 2400, 1300, 2100, 3100, 1800],
  pickup: [900, 750, 1100, 700],
  preview: [900, 1400, 800],
  silent: [1900, 2600, 1500, 3200],
  final: [2500],
  progress: [2000],
};

const KEY_WORDS = /\b(?:press|pulse|presione|tapez|appuyez sur|wählen Sie|premere|prema)\b/i;
const one = text => text.replace(/\s+/g, " ").trim();

export function createReader({ script, line, clock, requests, take = 0 }) {
  const turns = {};
  const slow = kind => { const list = script.latency?.[kind] ?? LATENCY[kind]; return list[(turns[kind] = (turns[kind] ?? take - 1) + 1) % list.length]; };

  // Where in the call the quoted words were heard. Requests start and end anywhere.
  function locate(transcript) {
    const wanted = one(transcript);
    let all = "";
    const starts = line.words.map(({ text, visit }) => { const start = all.length + (all ? 1 : 0); all += (all ? " " : "") + text.trim(); return { start, visit }; });
    let start = all.lastIndexOf(wanted), end = start + wanted.length;
    if (start < 0) {
      // Callwright may have joined two passages. The newest words decide.
      const tail = wanted.slice(-60);
      const at = all.lastIndexOf(tail.slice(tail.indexOf(" ") + 1));
      if (at < 0) return undefined;
      end = at + tail.length - tail.indexOf(" ") - 1;
      start = at;
      while (start > 0 && wanted.at(start - end - 1) === all[start - 1]) start--;
    }
    const visit = starts.findLast(s => s.start < end)?.visit;
    // A menu that plays again is still the same menu: a choice heard last time counts.
    let from = line.visits.indexOf(visit);
    while (from > 0 && line.visits[from - 1].name === visit.name) from--;
    const first = starts.find(s => line.visits.indexOf(s.visit) >= from)?.start ?? 0;
    return { visit, seen: all.slice(Math.max(start, first), end) };
  }

  const options = visit => visit.step.options ?? [];

  function auto({ system, user, schema }) {
    const actions = schema.properties.action.enum;
    const transcript = Array.isArray(user.current_incoming_transcript)
      ? user.current_incoming_transcript.map(p => p.text).join("") : user.current_incoming_transcript;
    const place = locate(transcript ?? "");
    const none = { action: "wait", keys: "", quote: "", destination: "", inputMode: "unknown", impliedKey: false, newSubmenu: false, route: "none", livePerson: false, evidence: "", sameMenu: false, first: 0, last: 0 };
    const reply = fields => {
      const result = {};
      for (const key of schema.required) result[key] = { ...none, ...fields }[key];
      if (!actions.includes(result.action)) return reply({});
      return result;
    };
    if (!place?.visit) return reply({});
    const { visit, seen } = place;
    const { kind } = visit.step;
    if (kind === "person") {
      // Two words can still be the end of a recording.
      const enough = seen.split(" ").length >= Math.min(3, one(String([visit.step.say].flat().find(p => typeof p === "string"))).split(" ").length);
      return reply(enough ? { action: "human", quote: seen, livePerson: true } : {});
    }
    if (kind === "voicemail") {
      return reply(seen.includes(visit.step.invitation) ? { action: "voicemail", quote: visit.step.invitation } : {});
    }
    if (kind !== "menu") return reply({});
    const inputMode = visit.step.input ?? "keypad";
    const tried = (user.attempted_options ?? []).map(one);
    const heard = options(visit).filter(o => seen.includes(o.text) && !tried.includes(one(o.text)) && (!o.needs || o.needs.test(system)));
    // Everything after a route that didn't help is second best.
    const choice = heard.find(o => o.route !== "fallback" || user.fallback_available !== false);
    if (choice && actions.includes("press")) {
      return reply({ action: "press", keys: choice.key, quote: choice.text, destination: choice.destination, inputMode, impliedKey: Boolean(choice.implied), route: choice.route ?? "direct", newSubmenu: visit.pass === 1 });
    }
    if (choice && actions.includes("public_information")) {
      return reply({ action: "public_information", keys: choice.key, quote: choice.text, destination: choice.destination, route: choice.route ?? "direct", sameMenu: true });
    }
    const keyword = seen.match(KEY_WORDS);
    if (keyword && actions.includes("menu")) {
      const from = Math.max(0, seen.lastIndexOf(" ", Math.max(0, keyword.index - 60)) + 1);
      return reply({ action: "menu", quote: seen.slice(from, keyword.index + keyword[0].length), inputMode });
    }
    return reply({ action: actions.includes("incomplete") && /press/.test(actions) ? "incomplete" : "wait", inputMode });
  }

  // Silent navigation cites numbered segments instead of quoting.
  function silent({ system, user, schema }) {
    const { phase, segments = [], tones = [] } = user;
    const has = key => key in schema.properties;
    if (has("allowed")) return { allowed: script.allowsMessage === true };
    const text = segments.map(s => s.text).join("");
    const place = locate(text);
    // The last segment holding each phrase, or 0 if it isn't there yet.
    const find = (phrase, from = 0) => {
      const list = segments.filter(s => s.id > from);
      let joined = "";
      const ends = list.map(s => { joined += s.text; return { id: s.id, start: joined.length - s.text.length, end: joined.length }; });
      const at = joined.lastIndexOf(phrase);
      if (at < 0) return undefined;
      return { startId: ends.find(e => at + 1 <= e.end && at >= e.start - 1)?.id, endId: ends.find(e => at + phrase.length <= e.end)?.id };
    };
    const answers = Object.values(script.steps).filter(s => s.answer);
    const held = answers.map(s => ({ ...s.answer, finalRead: s.finalRead, at: find(s.answer.when) })).findLast(a => a.at);
    if (has("ending")) {
      const closed = Object.values(script.steps).map(s => s.closed && { ...s.closed, at: find(s.closed.when) }).find(c => c?.at);
      return closed ? { ending: "closed", evidence: closed.at.endId, message: closed.message } : { ending: "none", evidence: 0, message: "" };
    }
    if (has("change")) return { change: "none", answer: "", evidence: 0 };
    if (has("asks")) return held
      ? { asks: "procedure", step: held.step ?? "", source: "facts", finished: true, answer: held.answer, evidence: held.at.endId }
      : { asks: "procedure", step: "", source: "menu", finished: true, answer: "", evidence: 0 };

    const visit = place?.visit, kind = visit?.step.kind;
    const last = tones.at(-1);
    const result = {
      scene: { menu: "menu", person: "person", voicemail: "voicemail", hold: "hold" }[visit?.step.scene ?? kind] ?? "recording",
      progress: held ? "complete" : "missing", answer: held?.answer ?? "", evidence: held?.at.endId ?? 0, action: "wait",
    };
    // On some calls the read after the hang-up judged the same words differently.
    if (phase === "final" && held?.finalRead) return { ...result, progress: held.finalRead, answer: "", evidence: 0 };
    if (phase !== "live") return result;
    const passed = visit && line.presses.filter(p => p.visit === visit).length;
    Object.assign(result, { transition: !last ? "initial" : kind === "menu" && !passed ? "new" : "same", access: "none", offer: 0, route: "", key: "", match: "none" });
    if (kind === "menu" && !held) {
      const from = last?.sentThrough ?? 0;
      const list = options(visit);
      // "possible" is the model's own word for a choice that may not be the best one.
      // Before it had that word, it pressed such a key at once when told to find staff.
      const tempted = has("match") || /only job is to reach a person/.test(system);
      const wholeMenu = visit.pass > 1 || visit.done;
      const choice = list.find(o => o.match !== "possible" && find(o.text, from)) ?? list.find(o => o.match === "possible" && find(o.text, from) && tempted && !wholeMenu);
      const at = choice && find(choice.text, from);
      if (at) Object.assign(result, { action: "press", access: "public", key: choice.key, route: choice.destination, offer: last ? at.startId : at.endId, match: choice.match ?? "clear" });
    }
    for (const key of Object.keys(result)) if (!has(key)) delete result[key];
    return result;
  }

  function progress() {
    const visit = line.visits.at(-1);
    const { kind } = visit.step;
    if (kind === "person") return "person";
    if (kind === "hold") return "waiting";
    return visit.pass > 3 ? "stuck" : "moving";
  }

  return async function fetch(url, { body, signal } = {}) {
    const request = typeof body === "string" ? JSON.parse(body) : {};
    const name = request.text?.format?.name;
    const [system, message] = (request.input ?? []).map(part => part.content);
    let kind, answer;
    if (name === "phone_menu_decision") {
      const { schema } = request.text.format;
      const user = JSON.parse(message);
      const input = { system, user, schema };
      if (!schema.properties.action || "phase" in user || user.segments) {
        kind = ["final", "reread"].includes(user.phase) || !user.phase ? "final" : "silent";
        answer = silent(input);
      } else {
        const actions = schema.properties.action.enum.join();
        kind = actions === "human,wait" ? "pickup" : actions === "menu,wait" ? "preview" : "main";
        answer = auto(input);
      }
      requests.push({ at: clock.now(), kind, answer });
    } else if (name === "call_progress") {
      kind = "progress";
      answer = { state: progress() };
    } else {
      // Scoring the finished call and recording fixed lines are not what these cases test.
      return { ok: false, status: 503, text: async () => "not part of a saved call", json: async () => ({}) };
    }
    const ms = slow(kind);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, ms);
      const abort = () => { clearTimeout(timer); reject(signal.reason ?? new Error("aborted")); };
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    });
    return { ok: true, status: 200, json: async () => ({ output_text: JSON.stringify(answer) }) };
  };
}
