// Plays recorded phone lines from past calls to the live menu model in real time. No phone calls, no voice.
//   OPENAI_API_KEY=... node twilio/eval/mode-replay.mjs [runs] ["part of a line's name"] [auto|inquiry|navigate]
// A key moves the line on, as on the real call. A menu that hears no key repeats, then moves on.
// `inquiry` is the retired listen-first engine, kept to compare against. The voice is not simulated,
// so this shows routing and finishing, not what a menu does when Callwright talks to it.
import { createMenuInspection, menuObjectives } from "../src/menu-inspection.mjs";
import { decideMenu } from "../src/menu-decision.mjs";
import { buildBrief } from "../src/brief.mjs";
import { lines } from "../test/fixtures/recorded-lines.mjs";

const apiKey = process.env.OPENAI_API_KEY, model = process.env.CALLWRIGHT_DELEGATE_MODEL || "gpt-5.6-terra";
if (!apiKey) throw Error("OPENAI_API_KEY required");
const CHARS_PER_SECOND = 16, STEP_MS = 100, LIMIT_MS = 330000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function replay(line, mode) {
  const job = { call_type: "general_inquiry", principal: { anonymous: true },
    target: { business_name: line.business, phone_number: "+15555550100" },
    request: { summary: line.goal, opening_ask: line.ask ?? line.goal, goal_type: "information", ...line.request },
    ...(line.constraints && { constraints: line.constraints }) };
  const brief = buildBrief(job, {});
  const start = Date.now(), at = () => Math.round((Date.now() - start) / 100) / 10;
  const call = { callSid: "replay", connectedAt: start, playedTone: 0 }, keys = [], events = [];
  let stage = line.start, active = true, said = "", checks = 0, person;
  const socket = { readyState: 1, OPEN: 1, send(frame, cb) {
    const digit = JSON.parse(frame).dtmf?.digits;
    if (digit) keys.push({ digit, stage, at: at() });
    cb?.();
  } };
  const provider = { getWebSocket: () => socket, modelSend: (_, m) => { if (/person/i.test(m.content)) person ??= at(); }, twilioSend() {} };
  let tone = 0;
  const menu = createMenuInspection({
    call, mode, stateful: true, silentIvrV2: true, information: mode === "auto" && brief.information, finishOnAnswer: brief.recordedAnswers,
    ...menuObjectives(job, mode === "navigate" ? undefined : brief.plan), recordedAnswers: brief.recordedAnswers, onVoicemail() { active = false; events.push("voicemail"); },
    isActive: () => active, onDecision: (evt, d) => { if (/hangup|person|human|answer|failed/.test(evt)) events.push(`${at()} ${evt} ${d?.reason ?? ""}`); if (evt === "phone_menu.request") checks++; },
    onTone() { const n = ++tone; setTimeout(() => { call.playedTone = n; menu.playback?.(n, Date.now()); }, 400); },
    decide: input => decideMenu(input, { apiKey, model }),
  });
  let ended;
  const run = text => (async () => {
    // Words arrive about half a second behind the sound.
    const words = text.split(/(?<=\s)/);
    let chars = 0, sent = "";
    for (const word of words) {
      sent += word; chars += word.length;
      if (chars >= CHARS_PER_SECOND / 2) {
        const pressed = keys.length;
        for (let t = 0; t < chars / CHARS_PER_SECOND * 1000; t += STEP_MS) { await sleep(STEP_MS); menu.audio(Date.now()); if (step()) return "ended"; }
        menu.transcript(Date.now(), provider, "stream", (said ? " " : "") + sent.trim()); said += sent;
        sent = ""; chars = 0;
        if (keys.length > pressed) return "key";
      }
    }
    if (sent) { menu.audio(Date.now()); menu.transcript(Date.now(), provider, "stream", " " + sent.trim()); }
    return "done";
  })();
  function step() {
    if (!active) return true;
    ended = menu.tick(Date.now());
    if (ended || Date.now() - start > LIMIT_MS) { ended ??= "replay limit"; active = false; }
    if (menu.answered) { ended = "talking to a person"; active = false; }
    return !active;
  }
  const pause = async ms => { const n = keys.length; for (let t = 0; t < ms; t += STEP_MS) { await sleep(STEP_MS); if (step()) return "ended"; if (keys.length > n) return "key"; } return "done"; };
  let plays = 0;
  while (active) {
    const node = line.stages[stage], before = keys.length;
    let how = await run(node.text);
    if (how === "done") how = await pause(node.pause ?? 3000);
    if (how === "ended") break;
    const key = keys.length > before ? keys.at(-1).digit : undefined;
    const next = key !== undefined ? node.keys?.[key] : undefined;
    if (next) { stage = next; plays = 0; await pause(1500); }
    else if (key !== undefined) { ended = `wrong key ${key} at ${stage}`; active = false; }
    else if (++plays >= (node.plays ?? 2)) { if (!node.then) { ended = "line hung up"; active = false; } else { stage = node.then; plays = 0; } }
  }
  const seconds = at();
  const answer = menu.recordedAnswer?.answer ?? (menu.finishNavigation ? (await menu.finishNavigation())?.answer : undefined);
  return { line: line.name, mode, ended, seconds, keys: keys.map(k => k.digit).join(""), route: keys.map(k => `${k.digit}@${k.stage}:${k.at}s`).join(" "), checks, person, answer, events };
}

const [runs = "1", part = "", only] = process.argv.slice(2);
const jobs = lines.filter(l => l.name.includes(part)).flatMap(l => (only ? [only] : ["inquiry", "auto"]).flatMap(mode => Array.from({ length: Number(runs) }, () => [l, mode])));
const results = await Promise.all(jobs.map(async ([l, mode], i) => { await sleep(i * 400); return replay(l, mode); }));
let failed = 0;
for (const r of results) {
  const want = lines.find(l => l.name === r.line).want;
  const ok = r.keys.match(want.keys) && (want.answer ? want.answer.test(r.answer ?? "") : !r.answer) && (!want.person || r.ended === "talking to a person");
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${r.mode} | ${r.line} | ${r.ended} at ${r.seconds}s | ${r.route || "no keys"} | ${r.checks} checks${r.answer ? " | " + r.answer : ""}`);
  if (process.env.DEBUG) console.log("   " + r.events.join("\n   "));
}
process.exitCode = failed ? 1 : 0;
