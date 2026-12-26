// The far end of a simulated Twilio call. It plays a scenario as 8 kHz mu-law in
// real time over a Media Streams socket, and obeys the keys sent back.
import { nextStep, ringTone } from "./worker.mjs";
import { isSpeech } from "../src/audio.mjs";

const FRAME = 160;          // 20 ms
const BYTES_PER_MS = 8;
const TONE_MS = 390;        // How long Twilio took to play one key on real calls.
const STEP_GAP_MS = 300;    // Between steps, for the webhook round trip.
const REPLY_WAIT_MS = 6000, REPLY_DONE_MS = 1200;

// G.711 mu-law, the encoder that src/audio.mjs has no need for.
function encode(sample) {
  const sign = sample < 0 ? 0x80 : 0;
  const level = Math.min(Math.abs(sample), 32635) + 0x84;
  const exponent = Math.max(0, 31 - Math.clz32(level) - 7);
  return ~(sign | (exponent << 4) | ((level >> (exponent + 3)) & 0x0f)) & 0xff;
}

// 16-bit PCM at a multiple of 8 kHz. Averaging each group is filter enough for speech.
export function toMulaw(pcm, rate) {
  const group = rate / 8000;
  const out = Buffer.alloc(Math.floor(pcm.length / 2 / group));
  for (let i = 0; i < out.length; i++) {
    let sum = 0;
    for (let j = 0; j < group; j++) sum += pcm.readInt16LE((i * group + j) * 2);
    out[i] = encode(Math.round(sum / group));
  }
  return out;
}

const silence = ms => Buffer.alloc(ms * BYTES_PER_MS, 0xff);
const ringing = () => toMulaw(Buffer.from(ringTone()).subarray(44), 8000);

// `clip(item)` returns the mu-law audio for one spoken item. `timeLimit` is the
// one asked of Twilio, in seconds: the line hangs up when it is reached.
export function createLocalLine({ scenario, clip, socket, callSid, streamSid, customParameters = {}, timeLimit, onWords, onEnd }) {
  const log = [];
  const startedAt = Date.now();
  let step, parts, position, playedAt, ended = false, frames = 0, entries = 0;
  let queuedUntil = 0;       // when audio and tones already sent to the line finish
  let agentSpokeAt, agentQuietFrom;
  const pending = new Set(); // digits, marks and speech Twilio has buffered but not played
  const send = message => socket.send(JSON.stringify({ streamSid, ...message }));
  const later = (ms, run, onClear) => {
    const item = { onClear, timer: setTimeout(() => { pending.delete(item); if (!ended) run(); }, ms) };
    pending.add(item);
  };

  // As Twilio does: drop buffered audio and unsent digits, and return the marks at once.
  function clear(now) {
    const dropped = [...pending];
    pending.clear();
    for (const { timer } of dropped) clearTimeout(timer);
    queuedUntil = now;
    if (agentQuietFrom > now) agentQuietFrom = now;
    for (const { onClear } of dropped) onClear?.();
  }

  function enter(name, detail) {
    log.push({ ms: Date.now() - startedAt, step: name, ...detail });
    if (name === "hangup") return end("line");
    step = name;
    entries++;
    parts = [{ audio: silence(STEP_GAP_MS) }];
    for (const item of scenario.steps[name].play) {
      if (item.pause) parts.push({ audio: silence(item.pause * 1000) });
      else if (item.ring) for (let i = 0; i < item.ring; i++) parts.push({ audio: ringing() });
      else parts.push({ audio: clip(item), text: item.text ?? item });
    }
    let at = 0;
    for (const part of parts) { part.start = at; at += part.audio.length; }
    position = 0;
    playedAt = undefined;
    // Speech still playing carries into the new step.
    agentSpokeAt = agentQuietFrom > Date.now() ? Date.now() : undefined;
  }

  const advance = heard => enter(nextStep(scenario.steps[step], step, heard), { from: step, ...heard });

  function press(digit) {
    if (scenario.steps[step].keys) advance({ digit });
    else log.push({ ms: Date.now() - startedAt, ignored: digit, during: step });
  }

  // The words played so far in this step, judged by how much of each clip has gone out.
  function spoken() {
    return parts.filter(p => p.text && position > p.start).map(p => {
      const share = Math.min(1, (position - p.start) / p.audio.length);
      return p.text.slice(0, share === 1 ? undefined : p.text.lastIndexOf(" ", Math.round(p.text.length * share)) + 1);
    }).join(" ");
  }

  const replied = () => agentSpokeAt !== undefined && Date.now() >= agentQuietFrom + REPLY_DONE_MS;

  function frame() {
    // A reply during the greeting counts too, and cuts the rest of it off.
    if (scenario.steps[step].reply && playedAt === undefined && replied()) {
      advance({ speech: "(speech)" });
      if (ended) return;
    }
    const total = parts.at(-1).start + parts.at(-1).audio.length;
    let audio = silence(20);
    if (position < total) {
      const part = parts.findLast(p => p.start <= position);
      const chunk = part.audio.subarray(position - part.start, position - part.start + FRAME);
      audio = chunk.length === FRAME ? chunk : Buffer.concat([chunk, silence(20)], FRAME);
      position += chunk.length;
      if (position >= total) playedAt = frames * 20;
      onWords?.(spoken(), entries, step);
    } else if (settle()) return;
    send({ event: "media", media: { track: "inbound", chunk: String(++frames), timestamp: String(frames * 20), payload: audio.toString("base64") } });
  }

  // After the last word: wait for a key or for the agent to speak, then move on.
  function settle() {
    const { keys, wait, reply } = scenario.steps[step];
    const waited = frames * 20 - playedAt;
    if (reply) {
      if (agentSpokeAt === undefined) { if (waited < REPLY_WAIT_MS) return false; advance({}); }
      else if (!replied()) return false;
      else advance({ speech: "(speech)" });
    } else if (keys && waited < wait * 1000) return false;
    else advance({});
    return ended;
  }

  socket.on("message", data => {
    if (ended) return;
    const message = JSON.parse(data.toString());
    const now = Date.now();
    if (message.event === "media") {
      const ms = Buffer.from(message.media.payload, "base64").length / BYTES_PER_MS;
      const from = Math.max(now, queuedUntil);
      queuedUntil = from + ms;
      // Speech counts once it plays, not when it is queued.
      if (isSpeech(message.media.payload)) later(from - now, () => { agentSpokeAt ??= from; agentQuietFrom = from + ms; });
    } else if (message.event === "dtmf") {
      for (const digit of message.dtmf.digits) {
        queuedUntil = Math.max(now, queuedUntil) + TONE_MS;
        later(queuedUntil - now, () => press(digit));
      }
    } else if (message.event === "mark") {
      const reply = () => send({ event: "mark", mark: message.mark });
      later(Math.max(0, queuedUntil - now), reply, reply);
    } else if (message.event === "clear") clear(now);
  });
  socket.on("close", () => end("callwright"));

  send({ event: "start", start: {
    streamSid, callSid, accountSid: "AC" + "a".repeat(32), tracks: ["inbound"], customParameters,
    mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 },
  } });
  enter(scenario.start);
  const clock = setInterval(() => {
    // Catch up with the wall clock, so a slow tick never slows the recording down.
    while (!ended && frames * 20 < Date.now() - startedAt) frame();
  }, 20);
  const limit = timeLimit && setTimeout(() => end("time limit"), timeLimit * 1000);

  function end(by) {
    if (ended) return;
    ended = true;
    clearInterval(clock);
    clearTimeout(limit);
    for (const { timer } of pending) clearTimeout(timer);
    const summary = { endedBy: by, seconds: Math.round((Date.now() - startedAt) / 100) / 10, step,
      heardInStep: spoken(), cutOff: playedAt === undefined, log };
    if (socket.readyState === socket.OPEN) { send({ event: "stop", stop: { callSid } }); socket.close(); }
    onEnd?.(summary);
  }
  return { hangUp: () => end("callwright") };
}
