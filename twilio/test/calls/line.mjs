// The far end of the call: the phone menu, the hold music and the person. It
// plays a saved call word by word, obeys the keys it is sent, and loses patience
// the way the real person did.
import { EventEmitter } from "node:events";

const FRAME_MS = 20;
const CHARS_PER_SECOND = 16;   // measured on the saved calls
const WORDS_LAG_MS = 500;      // from the end of a word to its transcript
const TONE_MS = 390;           // how long Twilio took to play one key
const SENTENCE_GAP_MS = 250;
const REPLY_DONE_MS = 900;     // a person answers once the agent has been quiet this long
const SILENCE = Buffer.alloc(FRAME_MS * 8, 0xff).toString("base64");
const SOUND = Buffer.alloc(FRAME_MS * 8).fill(Buffer.from([0x20, 0xa0])).toString("base64");

// Each spoken word carries its number in its own audio, so the line knows which
// words really reached the person and which were muted or cut off.
export function wordAudio(id, ms) {
  const nibbles = Buffer.from([12, 8, 4, 0].map(shift => (id >> shift) & 0x0f));
  return Buffer.alloc(Math.round(ms * 8), nibbles).toString("base64");
}
function wordIn(payload) {
  const [a, b, c, d] = Buffer.from(payload, "base64");
  return [a, b, c, d].every(byte => byte < 0x10) ? (a << 12) | (b << 8) | (c << 4) | d : undefined;
}

export class FakeSocket extends EventEmitter {
  OPEN = 1;
  readyState = 1;
  constructor(onSend) { super(); this.onSend = onSend; }
  send(data, done) { if (this.readyState === 1) this.onSend(JSON.parse(data.toString())); done?.(); }
  receive(message) { if (this.readyState === 1) this.emit("message", Buffer.from(JSON.stringify(message))); }
  close() { if (this.readyState === 3) return; this.readyState = 3; this.emit("close"); }
}

// `onWords(delta)` gets each transcript piece. `onTurn` gets each finished utterance.
export function createLine({ script, clock, callSid, customParameters, timeLimit, onWords, onTurn, onStep, word, onEnd, pickupMs = 0 }) {
  const streamSid = "MZ" + callSid.slice(2);
  const startedAt = clock.now();
  const visits = [];     // every step played, in order
  const heard = [];      // agent words that began to play on the line: { at, id, visit, text, whole }
  const presses = [];    // keys that reached the line: { at, key, visit }
  const words = [];      // transcript pieces delivered: { text, visit }
  const timers = new Set();
  let visit, parts, elapsed, ended = false, queuedUntil = 0, frames = 0;
  const later = (ms, run) => {
    const item = { run };
    item.timer = setTimeout(() => { timers.delete(item); if (!ended) run(); }, ms);
    timers.add(item);
    return item;
  };

  const socket = new FakeSocket(message => {
    if (ended) return;
    const now = clock.now();
    if (message.event === "media") {
      const id = wordIn(message.media.payload);
      const ms = Buffer.from(message.media.payload, "base64").length / 8;
      const from = Math.max(now, queuedUntil);
      queuedUntil = from + ms;
      if (id !== undefined) later(from - now, () => hear(id, from, ms)).drop = true;
    } else if (message.event === "dtmf") {
      // "W" is Twilio's half-second pause.
      for (const digit of message.dtmf.digits) {
        queuedUntil = Math.max(now, queuedUntil) + (/w/i.test(digit) ? 500 : TONE_MS);
        if (!/w/i.test(digit)) later(queuedUntil - now, () => press(digit)).drop = true;
      }
    } else if (message.event === "mark") {
      const reply = () => socket.receive({ event: "mark", streamSid, mark: message.mark });
      later(Math.max(0, queuedUntil - now), reply).mark = reply;
    } else if (message.event === "clear") {
      queuedUntil = now;
      for (const item of [...timers].filter(i => i.drop || i.mark)) {
        clearTimeout(item.timer);
        timers.delete(item);
        item.mark?.();
      }
    }
  });

  function hear(id, at, ms) {
    if (heard.at(-1)?.id !== id) heard.push({ id, at, visit, text: word(id).text, left: word(id).ms, whole: false });
    // Cut off partway, by Callwright or by the end of the call, it was never understood.
    const playing = heard.at(-1);
    later(ms, () => { playing.whole = (playing.left -= ms) <= 0; }).drop = true;
    visit.agentAt ??= at;
    visit.agentUntil = at + ms;
  }

  function press(key) {
    presses.push({ key, at: clock.now(), visit });
    const next = visit.step.keys?.[key];
    if (next) enter(next);
  }

  // Lays the words of one utterance on the time line, starting at `from`.
  function lay(utterance, from) {
    let at = from;
    for (const item of [utterance].flat()) {
      if (typeof item !== "string") { at += (item.pause ?? item.sound) * 1000; if (item.sound) parts.push({ from: at - item.sound * 1000, to: at }); continue; }
      for (const text of item.trim().split(/\s+/)) {
        const ms = (text.length + 1) / CHARS_PER_SECOND * 1000;
        parts.push({ from: at, to: at + ms, text });
        at += ms;
        if (/[.?!,]$/.test(text)) at += SENTENCE_GAP_MS;
      }
    }
    return at;
  }

  function enter(name) {
    if (name === "hang up") return end("line");
    const step = script.steps[name];
    visit = { name, step, at: clock.now(), pass: visits.filter(v => v.name === name).length + 1 };
    visits.push(visit);
    parts = [];
    elapsed = 0;
    visit.saidAt = lay(step.say ?? [], 300 + (visits.length === 1 ? pickupMs : 0));
    visit.speaksAt = visit.at + (parts.find(p => p.text)?.from ?? 0);    // after any ringing
    onStep?.(visit);
  }

  // A person: answers a question they heard in full, says hello again into a
  // silence, and hangs up when it lasts.
  function listen() {
    const { step } = visit;
    const now = clock.now() - visit.at;
    if (now < visit.saidAt) return;
    if (!visit.done) { visit.done = true; visit.greetedAt ??= visit.saidAt; onTurn({ visit, reply: visit.replies ?? 0 }); }
    if (visit.agentUntil !== undefined && clock.now() < visit.agentUntil + REPLY_DONE_MS) return;
    const replies = step.replies ?? [];
    const spokenTo = visit.agentUntil !== undefined && visit.agentUntil - visit.at > (visit.answeredAt ?? 0);
    const reply = replies[visit.replies ?? 0];
    if (spokenTo && reply) {
      const text = heard.filter(w => w.whole && w.visit === visit && w.at - visit.at > (visit.answeredAt ?? 0)).map(w => w.text).join(" ");
      if (reply.to.test(text)) {
        visit.replies = (visit.replies ?? 0) + 1;
        visit.answeredAt = now;
        visit.saidAt = visit.quietFrom = lay(reply.say, now + 200);
        visit.done = false;
        visit.next = reply.then;
        return;
      }
    }
    const quietSince = Math.max(visit.quietFrom ?? visit.saidAt, spokenTo ? visit.agentUntil - visit.at : 0);
    if (visit.next && now - quietSince > 300) return enter(visit.next);
    const patience = (step.patience ?? 20) * 1000;
    if (now - quietSince >= patience) { visit.gaveUp = true; return end("line"); }
    if (step.again && !visit.again && reply && now - quietSince >= patience * 0.6) {
      visit.again = true;
      visit.saidAt = lay(step.again, now);
      visit.done = false;
      visit.quietFrom = visit.saidAt - patience * 0.6;    // The hello doesn't restart their patience.
    }
  }

  // A spoken menu goes on only when it heard its answer. Otherwise it asks once
  // more, then gives up.
  function moveOn() {
    const { step, name, pass } = visit;
    const text = heard.filter(w => w.whole && w.visit === visit).map(w => w.text).join(" ");
    if (!step.hears || step.hears.test(text)) return enter(step.then);
    if (pass > 1) return end("line");
    enter(name);
  }

  function frame() {
    const from = clock.now() - visit.at;
    const loud = parts.some(p => p.from < from + FRAME_MS && p.to > from);
    for (const part of parts) if (part.text && !part.sent && part.to <= from) {
      part.sent = true;
      const piece = { text: " " + part.text, visit };
      later(WORDS_LAG_MS, () => { piece.at = clock.now(); words.push(piece); onWords(piece.text); });
    }
    if (visit.step.kind === "person") listen();
    else if (from >= visit.saidAt && !visit.done) {
      visit.done = true;
      visit.doneAt = clock.now();
      onTurn({ visit });
    }
    if (ended) return;
    if (visit.done && visit.step.then && visit.step.kind !== "person" && from >= visit.saidAt + (visit.step.after ?? 0) * 1000) moveOn();
    if (ended) return;
    elapsed += FRAME_MS;
    socket.receive({ event: "media", streamSid, media: { track: "inbound", chunk: String(++frames), timestamp: String(frames * FRAME_MS), payload: loud ? SOUND : SILENCE } });
  }

  function end(by) {
    if (ended) return;
    ended = true;
    clearInterval(player);
    clearTimeout(limit);
    for (const { timer } of timers) clearTimeout(timer);
    onEnd({ by, at: clock.now() });
    socket.receive({ event: "stop", streamSid, stop: { callSid } });
    socket.close();
  }
  socket.on("close", () => end("callwright"));

  let player, limit;
  return {
    socket, visits, heard, presses, words, startedAt,
    start() {
      socket.receive({ event: "start", streamSid, start: {
        streamSid, callSid, tracks: ["inbound"], customParameters,
        mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 },
      } });
      enter(script.start);
      player = setInterval(frame, FRAME_MS);
      if (timeLimit) limit = setTimeout(() => end("time limit"), timeLimit * 1000);
    },
    hangUp: () => end("callwright"),
    // When the transcript first held the whole option.
    optionHeardAt(name, option) {
      for (const pass of visits.filter(v => v.name === name)) {
        let text = "";
        for (const word of words) if (word.visit === pass && (text += word.text).includes(option)) return word.at;
      }
    },
  };
}
