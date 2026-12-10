// Warm handoff, spoken by the GPT-Live voice.
//
// The Dec 9, 2026 test (about 9:14 PM ET) left the caller's media stream when
// the handoff started. Twilio then spoke with <Say>: "Connecting you to Phil
// now.", "Are you still there?", "Thanks for hanging on. Just a moment more.",
// and "I have you on the line." Those lines are the realtime voice's job.
//
// The caller stays on the OpenAI realtime media stream the whole time Phil's
// phone is ringing and while Phil is asked to press 1. Each line is a
// session.commentary instruction. Twilio <Say> is emitted only with
// fallback:true, when the realtime session is already dead or never produces
// the join line. That is the only caller-facing Twilio speech in this path.
//
// After Phil presses 1, the realtime voice says "I have you on the line."
// Once that utterance has played, both legs move into a silent conference and
// the assistant drops off. It does not stay on the bridged conversation.

export const HANDOFF_LINES = {
  stillThere: "Are you still there?",
  hangingOn: "Thanks for hanging on. Just a moment more.",
  onTheLine: "I have you on the line.",
};

const COMFORT_LINES = [HANDOFF_LINES.stillThere, HANDOFF_LINES.hangingOn];

export const DEFAULT_HANDOFF_TIMING = {
  ringTimeoutMs: 45000,
  acceptTimeoutMs: 20000,
  introSilenceMs: 1500,
  introGiveUpMs: 8000,
  comfortMs: 10000,
};

export function connectingLine(name) {
  const who = String(name || "").trim() || "them";
  return `Connecting you to ${who} now.`;
}

export function screeningLine(name) {
  const who = String(name || "").trim() || "there";
  return `Hi ${who}, I have a caller holding for you. Press 1 to accept.`;
}

export function handoffLineSpoken(text, name) {
  return String(text || "").toLowerCase().includes(connectingLine(name).toLowerCase());
}

export function speakExactly(line) {
  return `Say exactly: "${line}" Then wait. Do not add anything after it.`;
}

export function keepCompanyInstruction(name) {
  const who = String(name || "").trim() || "they";
  return `You are staying on this call while ${who}'s phone rings. The caller still hears your voice. ` +
    `Keep them company. Do not go silent for long, do not say goodbye, and do not claim ${who} has answered until you are told they have. ` +
    `If they speak, answer briefly and stay with them.`;
}

export function resumeInstruction(name, why) {
  const who = String(name || "").trim() || "They";
  return `${who} ${why}. Tell the caller briefly, in your own voice, and offer to take a message. Stay on this call. Do not say goodbye immediately.`;
}

export function xmlEscape(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;",
  }[ch]));
}

export function containsSay(twiml) {
  return /<Say[\s>]/i.test(String(twiml || ""));
}

export function conferenceName(attemptId) {
  return `handoff-${String(attemptId || "").replace(/[^a-zA-Z0-9-]/g, "")}`;
}

// Owner's phone, after they answer. Bidirectional stream, no spoken prompt:
// the realtime voice asks them to press 1, and this socket carries that audio.
export function ownerStreamTwiml({ streamUrl, attemptId }) {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Connect><Stream url="${xmlEscape(streamUrl)}">` +
    `<Parameter name="attemptId" value="${xmlEscape(attemptId)}"/></Stream></Connect></Response>`;
}

// Both people, after the realtime voice has introduced them. No hold music,
// no beep, no <Say>. Leaving the caller's stream is what drops the assistant.
export function conferenceTwiml(name) {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Dial><Conference beep="false" startConferenceOnEnter="true" endConferenceOnExit="true" waitUrl="">${xmlEscape(name)}</Conference></Dial></Response>`;
}

// Used only when the realtime session cannot speak. `fallback: true` on the command.
export function fallbackSayTwiml(line, { conferenceName: name } = {}) {
  const say = `<Say>${xmlEscape(line)}</Say>`;
  const rest = name
    ? `<Dial><Conference beep="false" startConferenceOnEnter="true" endConferenceOnExit="true" waitUrl="">${xmlEscape(name)}</Conference></Dial>`
    : `<Pause length="2"/>`;
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${say}${rest}</Response>`;
}

export function suppressInboundIdle(phase) {
  return phase === "ringing" || phase === "screening" || phase === "introducing" || phase === "bridging";
}

function speak(state, line) {
  if (state.realtimeAlive) return { type: "commentary", content: speakExactly(line), line };
  return { type: "caller_twiml", fallback: true, twiml: fallbackSayTwiml(line), line };
}

function resume(state, now, outcome, why) {
  const next = freeze({ ...state, phase: "resumed", outcome }, now);
  const commands = [{ type: "hangup_owner" }];
  if (next.realtimeAlive) commands.push({ type: "commentary", content: resumeInstruction(state.principalName, why) });
  else commands.push({ type: "caller_twiml", fallback: true, twiml: fallbackSayTwiml(`${state.principalName || "They"} ${why}.`), line: why });
  return { state: next, commands };
}

function freeze(state, now) {
  if (state.durationFrozen) return state;
  return {
    ...state,
    durationFrozen: true,
    durationSeconds: Math.max(0, Math.round((now - state.startedAt) / 1000)),
  };
}

function bridge(state, now, { sayLine } = {}) {
  const name = conferenceName(state.attemptId);
  const twiml = sayLine ? fallbackSayTwiml(sayLine, { conferenceName: name }) : conferenceTwiml(name);
  const next = freeze({ ...state, phase: "bridged", outcome: "bridged" }, now);
  const spoken = { type: sayLine ? "caller_twiml" : "caller_twiml", twiml, bridge: true, fallback: Boolean(sayLine), line: sayLine };
  return {
    state: next,
    commands: [
      { type: "owner_twiml", twiml, bridge: true, fallback: Boolean(sayLine) },
      spoken,
      ...(state.ruleId ? [{ type: "consume_rule", ruleId: state.ruleId }] : []),
    ],
  };
}

export function initialHandoffState({
  attemptId, callSid, principalName, source, ruleId = null, realtimeAlive = true, timing = {},
} = {}) {
  return {
    attemptId,
    callSid,
    principalName: String(principalName || "").trim(),
    source,
    ruleId,
    phase: "idle",
    outcome: null,
    realtimeAlive: Boolean(realtimeAlive),
    startedAt: null,
    lastComfortAt: null,
    comfortIndex: 0,
    screeningStartedAt: null,
    introPromptedAt: null,
    introHeard: false,
    introRetried: false,
    lastAgentAudioAt: null,
    durationFrozen: false,
    durationSeconds: 0,
    timing: { ...DEFAULT_HANDOFF_TIMING, ...timing },
  };
}

export function handoffSnapshot(state, now = Date.now()) {
  if (!state || state.phase === "idle") return null;
  const terminal = state.phase === "bridged" || state.phase === "resumed" || state.phase === "failed";
  const duration = state.durationFrozen
    ? state.durationSeconds
    : Math.max(0, Math.round(((now || state.startedAt) - state.startedAt) / 1000));
  const outcome = state.phase === "bridged" ? "bridged"
    : state.phase === "failed" ? "failed"
      : state.phase === "resumed" ? (state.outcome || "no_answer")
        : null;
  return {
    status: state.phase === "bridged" ? "bridged" : state.phase === "resumed" ? "resumed" : state.phase === "failed" ? "failed" : "in_progress",
    call_id: state.callSid,
    attempt_id: state.attemptId,
    // "answered" matches a bridged live call: Phil pressed 1 and joined.
    phase: state.phase === "bridged" ? "answered" : state.phase === "resumed" ? "message" : state.phase,
    source: state.source,
    outcome,
    duration_seconds: duration,
    resumed_message_taking: state.phase === "resumed" || state.phase === "failed",
    retryable: state.phase === "failed",
    terminal,
  };
}

// Pure transition. Never puts <Say> on a command unless fallback is true.
export function reduceHandoff(state, event) {
  const now = event.now ?? state.startedAt ?? 0;
  if (event.type === "start") {
    const next = {
      ...state,
      phase: "ringing",
      startedAt: now,
      lastComfortAt: now,
    };
    const commands = [];
    if (!event.alreadySpoken) commands.push(speak(next, connectingLine(state.principalName)));
    if (next.realtimeAlive) commands.push({ type: "commentary", content: keepCompanyInstruction(state.principalName) });
    return { state: next, commands };
  }

  if (state.phase === "bridged" || state.phase === "resumed" || state.phase === "failed" || state.phase === "idle") {
    return { state, commands: [] };
  }

  if (event.type === "realtime_dead") {
    return { state: { ...state, realtimeAlive: false }, commands: [] };
  }

  if (event.type === "dial_failed") {
    const next = freeze({ ...state, phase: "failed", outcome: "failed", realtimeAlive: state.realtimeAlive }, now);
    const why = "could not be reached just now";
    const commands = [];
    if (next.realtimeAlive) commands.push({ type: "commentary", content: resumeInstruction(state.principalName, why) });
    else commands.push(speak({ ...next, realtimeAlive: false }, `${connectingLine(state.principalName)} I can't complete that right now.`));
    return { state: next, commands };
  }

  if (event.type === "caller_left") {
    if (state.phase === "bridging") return { state, commands: [] };
    return { state: freeze({ ...state, phase: "resumed", outcome: state.outcome || "no_answer" }, now), commands: [{ type: "hangup_owner" }] };
  }

  if (event.type === "owner_answered") {
    if (state.phase !== "ringing" && state.phase !== "screening") return { state, commands: [] };
    if (state.phase === "screening") return { state, commands: [] };
    const next = { ...state, phase: "screening", screeningStartedAt: now };
    return { state: next, commands: [speak(next, screeningLine(state.principalName))] };
  }

  if (event.type === "dtmf") {
    if (event.digit !== "1") return { state, commands: [] };
    if (state.phase !== "ringing" && state.phase !== "screening") return { state, commands: [] };
    const next = { ...state, phase: "introducing", introPromptedAt: now, introHeard: false };
    return { state: next, commands: [speak(next, HANDOFF_LINES.onTheLine)] };
  }

  if (event.type === "agent_audio") {
    const heardIntro = state.phase === "introducing" && state.introPromptedAt != null && now >= state.introPromptedAt;
    return {
      state: { ...state, lastAgentAudioAt: now, introHeard: state.introHeard || heardIntro },
      commands: [],
    };
  }

  if (event.type === "owner_ended") {
    const status = String(event.status || "");
    if (state.phase === "introducing" || state.phase === "bridging") return { state, commands: [] };
    const outcome = status === "busy" ? "busy" : status === "failed" ? "failed" : state.phase === "screening" ? "declined" : "no_answer";
    const why = outcome === "busy" ? "is on another call" : outcome === "declined" ? "didn't accept the call" : "didn't pick up";
    return resume(state, now, outcome, why);
  }

  if (event.type === "tick") {
    const timing = state.timing;
    if (state.phase === "ringing" && state.startedAt != null && now - state.startedAt >= timing.ringTimeoutMs) {
      return resume(state, now, "no_answer", "didn't pick up");
    }
    if (state.phase === "screening" && state.screeningStartedAt != null && now - state.screeningStartedAt >= timing.acceptTimeoutMs) {
      return resume(state, now, "declined", "didn't accept the call");
    }
    if (state.phase === "introducing") {
      const sincePrompt = state.introPromptedAt == null ? 0 : now - state.introPromptedAt;
      const sinceAudio = state.lastAgentAudioAt == null ? Infinity : now - state.lastAgentAudioAt;
      if (state.introHeard && sinceAudio >= timing.introSilenceMs) return bridge(state, now);
      if (!state.introHeard && sincePrompt >= timing.introGiveUpMs) {
        if (!state.introRetried && state.realtimeAlive) {
          const next = { ...state, introRetried: true, introPromptedAt: now, introHeard: false };
          return { state: next, commands: [speak(next, HANDOFF_LINES.onTheLine)] };
        }
        // The realtime session never produced the join line.
        return bridge({ ...state, realtimeAlive: false }, now, { sayLine: HANDOFF_LINES.onTheLine });
      }
    }
    if (state.phase === "ringing") {
      const quiet = event.quietForMs ?? 0;
      const sinceComfort = state.lastComfortAt == null ? Infinity : now - state.lastComfortAt;
      if (quiet >= timing.comfortMs && sinceComfort >= timing.comfortMs) {
        const line = COMFORT_LINES[state.comfortIndex % COMFORT_LINES.length];
        const next = { ...state, comfortIndex: state.comfortIndex + 1, lastComfortAt: now };
        return { state: next, commands: [speak(next, line)] };
      }
    }
    return { state, commands: [] };
  }

  return { state, commands: [] };
}
