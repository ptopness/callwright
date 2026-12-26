// Practice phone line: a Cloudflare Worker that answers Twilio's webhooks with a
// scripted menu. It shares nothing with the live Callwright server.
//
// Settings (Worker variables):
//   KEY       long random string, the first part of every path. Keeps strangers out.
//   CALLERS   comma-separated numbers allowed to call. Anyone else is rejected, unbilled.
//   SCENARIO  the scenario that answers the next call. A call in progress keeps its own.
import { scenarios } from "./scenarios.mjs";

const DEFAULT_VOICE = "Polly.Joanna";
const escape = value => String(value).replace(/[<>&"']/g, c => `&#${c.charCodeAt(0)};`);

function playback(items, key) {
  return items.map(item => {
    if (typeof item === "string") item = { text: item };
    if (item.pause) return `<Pause length="${item.pause}"/>`;
    if (item.ring) return `<Play loop="${item.ring}">/${key}/ring.wav</Play>`;
    return `<Say voice="${item.voice ?? DEFAULT_VOICE}" language="${item.language ?? "en-US"}">${escape(item.text)}</Say>`;
  }).join("");
}

export function renderStep(scenarioName, stepName, key) {
  if (stepName === "hangup") return "<Response><Hangup/></Response>";
  const step = scenarios[scenarioName].steps[stepName];
  const next = `/${key}/at/${scenarioName}/${stepName}`;
  const audio = playback(step.play, key);
  // An empty result must reach us too, so a menu that times out moves on.
  if (step.keys) {
    return `<Response><Gather input="dtmf" numDigits="1" finishOnKey="" timeout="${step.wait}" actionOnEmptyResult="true" action="${next}">${audio}</Gather></Response>`;
  }
  if (step.reply) {
    return `<Response><Gather input="speech" timeout="6" speechTimeout="auto" actionOnEmptyResult="true" action="${next}">${audio}</Gather></Response>`;
  }
  return `<Response>${audio}<Redirect>${next}</Redirect></Response>`;
}

// Where a finished step leads. A key the menu didn't offer plays the menu again.
export function nextStep(step, name, { digit, speech }) {
  if (step.keys && digit) return Object.hasOwn(step.keys, digit) ? step.keys[digit] : name;
  if (step.reply && !speech) return step.silence;
  return step.then;
}

// US ringback: 440 and 480 Hz, two seconds on and four off. 8 kHz, 16-bit mono.
export function ringTone() {
  const rate = 8000, samples = rate * 6;
  const view = new DataView(new ArrayBuffer(44 + samples * 2));
  const ascii = (at, text) => [...text].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  ascii(0, "RIFF"); view.setUint32(4, 36 + samples * 2, true); ascii(8, "WAVEfmt ");
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  ascii(36, "data"); view.setUint32(40, samples * 2, true);
  for (let i = 0; i < rate * 2; i++) {
    const t = 2 * Math.PI * i / rate;
    view.setInt16(44 + i * 2, 5000 * (Math.sin(440 * t) + Math.sin(480 * t)), true);
  }
  return view.buffer;
}

const xml = body => new Response(`<?xml version="1.0" encoding="UTF-8"?>${body}`, { headers: { "Content-Type": "text/xml" } });
const notFound = () => new Response("Not found", { status: 404 });

export async function handle(request, env, log = entry => console.log(JSON.stringify(entry))) {
  const [key, route, scenarioName, stepName] = new URL(request.url).pathname.split("/").slice(1);
  if (!env.KEY || key !== env.KEY) return notFound();
  if (route === "ring.wav") {
    return new Response(ringTone(), { headers: { "Content-Type": "audio/wav", "Cache-Control": "public, max-age=86400" } });
  }
  if (request.method !== "POST") return notFound();
  const form = await request.formData();
  const record = entry => log({ practice_line: true, call: form.get("CallSid"), at: new Date().toISOString(), ...entry });

  if (route === "start") {
    const allowed = (env.CALLERS ?? "").split(",").map(n => n.trim()).filter(Boolean);
    if (!allowed.includes(form.get("From"))) {
      record({ event: "rejected" });
      return xml("<Response><Reject/></Response>");
    }
    if (!Object.hasOwn(scenarios, env.SCENARIO ?? "")) {
      record({ event: "no_scenario", scenario: env.SCENARIO });
      return xml("<Response><Say>No practice scenario is set.</Say><Hangup/></Response>");
    }
    const { start } = scenarios[env.SCENARIO];
    record({ event: "started", scenario: env.SCENARIO, step: start });
    return xml(renderStep(env.SCENARIO, start, key));
  }

  if (route === "at") {
    const steps = Object.hasOwn(scenarios, scenarioName) ? scenarios[scenarioName].steps : {};
    if (!Object.hasOwn(steps, stepName)) return notFound();
    const digit = form.get("Digits") || undefined;
    const speech = form.get("SpeechResult") || undefined;
    const step = nextStep(steps[stepName], stepName, { digit, speech });
    // The words could hold a name, and the script only needs to know there were some.
    record({ event: "moved", scenario: scenarioName, from: stepName, digit, spoke: speech && true, step });
    return xml(renderStep(scenarioName, step, key));
  }

  // Twilio's call status callback. The gap since the last step shows how much
  // of it played before the caller hung up.
  if (route === "status") {
    record({ event: "ended", status: form.get("CallStatus"), seconds: Number(form.get("CallDuration")) });
    return new Response(null, { status: 204 });
  }
  return notFound();
}

export default { fetch: (request, env) => handle(request, env) };
