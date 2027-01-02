import { TRANSCRIPTION_NOTICE } from "./handoff-brief.mjs";

// Warm handoff: the pure state machine behind the owner's ring.
//
// The caller stays with the GPT-Live voice while the owner's phone rings and
// while they decide. Each caller-facing line before the join is a
// session.commentary instruction. Twilio <Say> reaches the caller only with
// fallback:true: when the realtime session is already dead, and for the one
// line that plays as they move into the conference.
//
// Twilio speaks the owner's private brief and takes their key (see
// handoff-brief.mjs). After they press 1, both legs move into a silent
// conference and the assistant leaves the call.
//
// On a hybrid call the owner asked for the call, so there is no brief and no key.
// A live pickup is enough. If Twilio cannot tell who picked up, it asks for a key. Where live-conference.mjs is set up, the assistant moves
// into the conference too, introduces both people and then leaves.

// On a hybrid call the assistant is the caller, and it has already reached the
// person it asked for. Inbound wording here made it ask for them all over again.
function hybridHoldInstruction(principalName) {
  const who = principalName || "the person you are calling for";
  return `You have reached the right person, so that part of your task is done. Do not ask for them, their desk or anyone else again, and do not repeat your request. ` +
    `They are holding while ${who} is being connected. ${who} cannot hear either of you yet. ` +
    `If they speak, answer in a few words and say you are connecting ${who}. Do not thank them for holding, because you do that once ${who} joins. Otherwise wait quietly. ` +
    `Do not say goodbye or claim ${who} has joined until the system confirms it.`;
}

function stayWithCaller(principalName) {
  const who = principalName || "The person you asked for";
  return `Stay in conversation with the caller. ${who} is being briefed on another line and cannot hear either of you. ` +
    `Keep talking with the caller about what they called for. Do not mention the briefing or say that the caller cannot hear it.`;
}

export const CALLER_HOLD_PATH = "/handoff/caller-hold";

export const HANDOFF_WAIT_MS = 6000;

// Moving someone to the conference cuts off whoever is talking. Wait for a pause
// long enough that the assistant has finished and is not about to answer. "since" is
// when the owner joined, so the limit covers everything.
export const MOVE_WAIT_MS = 6000;
export function pausedForMove(now, { since, lastAgentAt = 0, lastCallerAt = 0 }) {
  return now - since >= MOVE_WAIT_MS || (now - (lastAgentAt || 0) >= 800 && now - (lastCallerAt || 0) >= 1500);
}

export function handoffWaitLine(name, index, { thanks = true } = {}) {
  const who = String(name || "").trim() || "the person you asked for";
  const lines = [`I'm still trying to reach ${who}.`, thanks ? "Thanks for your patience." : "I'm still connecting you.", "One more moment, please."];
  return lines[index % lines.length];
}

export const DEFAULT_HANDOFF_TIMING = {
  ringTimeoutMs: 45000,
  // Backstop. The owner prompt normally hangs up by itself when no key is pressed.
  acceptTimeoutMs: 60000,
  comfortMs: HANDOFF_WAIT_MS,
  // Owner accepted, but has not joined the conference.
  joinTimeoutMs: 8000,
  // The voice was already answering when the person was confirmed. Check once it is
  // quiet whether it asked them to hold. An instruction sent mid-sentence breaks it off,
  // and its transcript runs behind its audio.
  askQuietMs: 2000,
  askLimitMs: 6000,
};

const ASKED_TO_HOLD = /\b(?:could|can|would) you (?:please )?hold\b/i;
const ASKED_TO_HOLD_DE = /(?<!\p{L})(?:k[öo]nnt?en|w[üu]rden) Sie\b[^.?!]*(?<!\p{L})(?:warten|dranbleiben|gedulden|am Apparat bleiben|in der Leitung bleiben)(?!\p{L})/iu;
export const askedToHold = text => ASKED_TO_HOLD.test(text || "") || ASKED_TO_HOLD_DE.test(text || "");

export function connectingLine(name) {
  const who = String(name || "").trim() || "them";
  return `Connecting you to ${who} now.`;
}

// The name this call may use for the owner, or "" when it was left out or withheld.
export function spokenOwnerName(principal, config) {
  const name = !principal?.anonymous && principal?.name?.trim() || "";
  return name && name === config.outboundName ? config.principalName || name : name;
}

export function hybridHoldLine(principal, config, disclosureMode, { replyStarted = false } = {}) {
  const name = !principal?.anonymous && principal?.name?.trim();
  const disclose = disclosureMode !== "on_request";
  const owner = config.outboundName || config.principalName;
  const pronoun = !name ? "the person I'm calling for"
    : name === owner || name === config.principalName ? config.ownerObjectPronoun || "them" : "them";
  const request = `Could you hold for just a moment while I bring ${pronoun} on the line?`;
  if (replyStarted) return disclose ? `I'm an AI assistant. ${request}` : request;
  if (!name) return disclose ? `Hi, I'm an AI assistant. ${request}` : undefined;
  const intro = disclose ? "I'm an AI assistant calling" : "I'm calling";
  return `Hi, ${intro} on behalf of ${name}. ${request}`;
}

// What a call that connects the owner opens with, whoever answers.
export function hybridOpening(principal, config, disclosureMode) {
  return hybridHoldLine(principal, config, disclosureMode) ||
    `Hi. ${hybridHoldLine(principal, config, disclosureMode, { replyStarted: true })}`;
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
    `Speak naturally if they talk. Wait for the system's status updates and do not say goodbye or claim ${who} has answered before the system confirms it. ` +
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

// Both people. No hold music, no beep. Leaving the caller's stream is what drops the assistant.
// A muted owner hears the call and is not heard until they are introduced.
function conferenceAttrs({ statusCallback, muted } = {}) {
  const attrs = [`beep="false"`, `startConferenceOnEnter="true"`, `endConferenceOnExit="true"`, `waitUrl=""`];
  if (muted) attrs.push(`muted="true"`);
  if (statusCallback) {
    attrs.push(`statusCallback="${xmlEscape(statusCallback)}"`, `statusCallbackEvent="join leave end announcement"`, `statusCallbackMethod="POST"`);
  }
  return attrs.join(" ");
}

export function conferenceTwiml(name, { statusCallback, muted } = {}) {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Dial><Conference ${conferenceAttrs({ statusCallback, muted })}>${xmlEscape(name)}</Conference></Dial></Response>`;
}

// Spoken only when the realtime session cannot. A line that is not the final
// conference redirect must keep the call up: Twilio hangs up when the document ends.
export function fallbackSayTwiml(line, { conferenceName: name, holdUrl, statusCallback, muted } = {}) {
  const say = `<Say>${xmlEscape(line)}</Say>`;
  const rest = name
    ? `<Dial><Conference ${conferenceAttrs({ statusCallback, muted })}>${xmlEscape(name)}</Conference></Dial>`
    : `<Redirect method="POST">${xmlEscape(holdUrl || "")}</Redirect>`;
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${say}${rest}</Response>`;
}

export function conferenceStatusUrl(state) {
  const hold = String(state.holdUrl || "");
  const origin = hold.replace(/\/handoff\/caller-hold$/, "");
  if (!origin || origin === hold) return "";
  return `${origin}/handoff/conference?attempt=${encodeURIComponent(state.attemptId || "")}`;
}

export function callerHoldTwiml(holdUrl) {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Pause length="20"/><Redirect method="POST">${xmlEscape(holdUrl)}</Redirect></Response>`;
}

export function fallbackEndTwiml(line) {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${xmlEscape(line)}</Say><Hangup/></Response>`;
}

// After a handoff returns to message-taking, idle timing starts now, not from
// the quiet stretch while the owner was being briefed.
export function handoffIdleAnchor(lastAgentAt, resumedAt) {
  const agent = Number(lastAgentAt) || 0;
  const resumed = Number(resumedAt) || 0;
  return Math.max(agent, resumed);
}

// A resume may start the idle clock. It must not move a later goodbye or speech backward.
export function shouldAnchorActivity(previous, resumedAt) {
  const resumed = Number(resumedAt) || 0;
  if (!resumed) return false;
  const prior = Number(previous) || 0;
  return !prior || prior < resumed;
}

export function suppressInboundIdle(phase) {
  return phase === "ringing" || phase === "screening" || phase === "bridging";
}

// Commentary while the realtime session is on the call. Otherwise <Say> and a
// hold redirect, which does not end the call.
function speak(state, line) {
  if (state.realtimeAlive && !state.callerOffStream) {
    return { state, commands: [{ type: "commentary", content: speakExactly(line), line }] };
  }
  return {
    state,
    commands: [{ type: "caller_twiml", fallback: true, twiml: fallbackSayTwiml(line, { holdUrl: state.holdUrl }), line }],
  };
}

function resume(state, now, outcome, why, phase = "resumed") {
  const next = freeze({ ...state, phase, outcome }, now);
  const commands = [{ type: "hangup_owner" }];
  const line = `${state.principalName || "They"} ${why}.`;
  if (state.realtimeAlive && !state.callerOffStream) commands.push({ type: "commentary", content: state.source === "hybrid"
    ? `${state.principalName || "The person you are calling for"} could not join the call. If the person is speaking, let them finish. ` +
      "Apologize, tell them plainly that the connection did not work, thank them for holding, then use end_call. " +
      "Do not ask for anyone again. Do not offer a message, another call or a retry."
    : resumeInstruction(state.principalName, why) });
  else commands.push({ type: "caller_twiml", fallback: true, twiml: fallbackEndTwiml(line), line });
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

export const CALL_ENDED_LINE = "Sorry, the call ended before I could connect you.";
export const callEndedTwiml = () => `<Response><Say>${CALL_ENDED_LINE}</Say><Hangup/></Response>`;

export function ownerConnectingLine(transcribe) {
  return transcribe ? "Connecting you now, with a transcript." : "Connecting you now.";
}

export function callerBridgeLine(name, transcribe) {
  const who = name || "The person you asked for";
  return `Thanks for holding. ${who[0].toUpperCase()}${who.slice(1)} is on the line now.` +
    (transcribe ? " " + TRANSCRIPTION_NOTICE : "");   // heard before they join, so before any transcription
}

// The owner's key press returns their TwiML. The caller moves only once the
// conference confirms the owner joined.
function bridge(state, now, { transcribe, quiet, muted }) {
  const name = conferenceName(state.attemptId);
  const statusCallback = conferenceStatusUrl(state);
  const line = callerBridgeLine(state.principalName, transcribe);
  return {
    state: { ...state, phase: "bridging", bridgeStartedAt: now },
    commands: [
      // Quiet: the owner hears the call itself while they wait, so nothing talks over it.
      { type: "owner_twiml", bridge: true, twiml: quiet ? conferenceTwiml(name, { statusCallback, muted })
        : fallbackSayTwiml(ownerConnectingLine(transcribe), { conferenceName: name, statusCallback, muted }) },
      { type: "caller_twiml", twiml: fallbackSayTwiml(line, { conferenceName: name, statusCallback }), bridge: true, fallback: true, line },
    ],
  };
}

export function initialHandoffState({
  attemptId, callSid, principalName, source, ruleId = null, rule = null, realtimeAlive = true, holdUrl = "", timing = {},
} = {}) {
  return {
    attemptId,
    callSid,
    principalName: String(principalName || "").trim(),
    source,
    ruleId,
    rule: rule || null,
    phase: "idle",
    outcome: null,
    realtimeAlive: Boolean(realtimeAlive),
    startedAt: null,
    lastComfortAt: null,
    comfortIndex: 0,
    pendingAsk: null,
    pendingDisclosure: false,   // asked, but without the required AI disclosure
    holdUrl,
    callerOffStream: false,
    screeningStartedAt: null,
    bridgeStartedAt: null,
    ownerJoined: false,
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
    // "answered" matches a bridged live call: the owner accepted and joined.
    phase: state.phase === "bridged" ? "answered" : state.phase === "resumed" ? "message" : state.phase,
    source: state.source,
    outcome,
    duration_seconds: duration,
    resumed_message_taking: state.source !== "hybrid" && (state.phase === "resumed" || state.phase === "failed"),
    retryable: state.phase === "failed",
    terminal,
  };
}

// Pure transition. Never puts <Say> on a command unless fallback is true.
export function reduceHandoff(state, event) {
  const now = event.now ?? state.startedAt ?? 0;
  if (event.type === "start") {
    let next = {
      ...state,
      phase: "ringing",
      startedAt: now,
      lastComfortAt: now,
    };
    const commands = [];
    const guidance = `Guidance for the rest of the hold, never to be read aloud: ${hybridHoldInstruction(state.principalName)}`;
    const line = state.source === "hybrid" && event.hybridOpening;
    const replying = state.source === "hybrid" && event.replyStarted && next.realtimeAlive && !next.callerOffStream;
    if (state.source === "hybrid" && (event.alreadySpoken || replying)) commands.push({ type: "caller_instruction", content: guidance });
    if (replying && !event.alreadySpoken) next.pendingAsk = line || connectingLine(state.principalName);
    if (!event.alreadySpoken && !replying) {
      const spoken = speak(next, line || connectingLine(state.principalName));
      next = spoken.state;
      // One message for the hold line and what follows it. GPT-Live can speak
      // commentary aloud, so a second message here cut off or continued the line.
      if (state.source === "hybrid") for (const cmd of spoken.commands) {
        if (cmd.type !== "commentary") continue;
        cmd.content += " " + guidance;
      }
      commands.push(...spoken.commands);
    }
    if (state.source !== "hybrid" && next.realtimeAlive && !next.callerOffStream) {
      commands.push({ type: "commentary", content: keepCompanyInstruction(state.principalName) });
    }
    return { state: next, commands };
  }

  if (state.phase === "bridged" || state.phase === "resumed" || state.phase === "failed" || state.phase === "idle") {
    return { state, commands: [] };
  }

  if (event.type === "realtime_dead") {
    return { state: { ...state, realtimeAlive: false }, commands: [] };
  }

  if (event.type === "dial_failed") {
    return resume(state, now, "failed", "could not be reached just now", "failed");
  }

  if (event.type === "caller_left") {
    const early = state.source === "hybrid";   // nobody can say yet who ended it, only that the owner didn't miss it
    return { state: freeze({ ...state, phase: "resumed", outcome: state.outcome || (early ? "ended_before_connected" : "no_answer") }, now),
      commands: [{ type: "hangup_owner", ...(early && state.phase !== "ringing" && { tell: true }) }] };
  }

  // The media websocket closed. The telephone call is still up unless caller_left
  // already ran. Hold the caller, and leave the owner leg alone.
  if (event.type === "caller_media_lost") {
    // Once the owner has joined, the caller is already being moved to the
    // conference. A hold sent now could land after that move and undo it.
    if (state.phase === "bridging" && state.ownerJoined) return { state, commands: [] };
    if (!["ringing", "screening", "bridging"].includes(state.phase)) return { state, commands: [] };
    return reduceHandoff({ ...state, realtimeAlive: false }, { type: "caller_hold", now });
  }

  if (event.type === "caller_off_stream") {
    return { state: { ...state, callerOffStream: true, realtimeAlive: false }, commands: [] };
  }

  if (event.type === "owner_answered") {
    if (state.phase !== "ringing") return { state, commands: [] };
    return {
      state: { ...state, phase: "screening", screeningStartedAt: now },
      // A hybrid call already has its hold guidance. Leave that conversation alone.
      commands: state.source !== "hybrid" && state.realtimeAlive && !state.callerOffStream
        ? [{ type: "caller_instruction", content: stayWithCaller(state.principalName) }]
        : [],
    };
  }

  if (event.type === "caller_hold") {
    if (state.callerOffStream || !state.holdUrl) {
      return { state: { ...state, realtimeAlive: false, callerOffStream: true }, commands: [] };
    }
    return {
      state: { ...state, realtimeAlive: false, callerOffStream: true },
      commands: [{
        type: "caller_twiml", fallback: true,
        twiml: fallbackSayTwiml("Thanks for holding. Just a moment.", { holdUrl: state.holdUrl }),
        line: "Thanks for holding. Just a moment.",
      }],
    };
  }

  if (event.type === "owner_key") {
    // A quick key press can arrive before the "answered" callback does.
    if (state.phase !== "ringing" && state.phase !== "screening") return { state, commands: [] };
    if (event.digit === "1") return bridge(state, now, event);
    if (event.digit === "2") return resume(state, now, "declined", "is unavailable");
    // Any other key replays the prompt, so its deadline starts over.
    return { state: state.phase === "screening" ? { ...state, screeningStartedAt: now } : state, commands: [] };
  }

  if (event.type === "owner_voicemail") {
    if (state.phase !== "ringing" && state.phase !== "screening") return { state, commands: [] };
    return resume(state, now, "no_answer", "didn't pick up");
  }

  if (event.type === "owner_joined") {
    return { state: state.phase === "bridging" ? { ...state, ownerJoined: true } : state, commands: [] };
  }

  if (event.type === "bridge_ok") {
    if (state.phase !== "bridging") return { state, commands: [] };
    const next = freeze({ ...state, phase: "bridged", outcome: "bridged" }, now);
    return { state: next, commands: state.ruleId ? [{ type: "consume_rule", ruleId: state.ruleId }] : [] };
  }

  if (event.type === "bridge_failed") {
    if (state.phase !== "bridging") return { state, commands: [] };
    return resume(state, now, "failed", "could not be connected");
  }

  if (event.type === "owner_ended") {
    const status = String(event.status || "");
    const joining = state.phase === "bridging";
    const outcome = status === "busy" ? "busy"
      : status === "failed" ? "failed"
        : (state.phase === "screening" || joining) ? "declined"
          : "no_answer";
    const why = outcome === "busy" ? "is on another call"
      : joining ? "hung up before you were connected"
        : outcome === "declined" ? "didn't accept the call"
          : "didn't pick up";
    return resume(state, now, outcome, why);
  }

  if (event.type === "asked_to_hold") return { state: { ...state, pendingAsk: null, pendingDisclosure: Boolean(event.undisclosed) }, commands: [] };

  if (event.type === "tick") {
    const timing = state.timing;
    if (state.phase === "bridging") {
      // Only for an owner who never joined. After that, the caller's redirect settles the
      // bridge, and a failed one puts the caller back before the owner leg ends.
      if (!state.ownerJoined && now - state.bridgeStartedAt >= timing.joinTimeoutMs) return resume(state, now, "failed", "could not be connected");
      return { state, commands: [] };
    }
    if (state.phase === "ringing" && state.startedAt != null && now - state.startedAt >= timing.ringTimeoutMs) {
      return resume(state, now, "no_answer", "didn't pick up");
    }
    if (state.phase === "screening") {
      if (state.screeningStartedAt != null && now - state.screeningStartedAt >= timing.acceptTimeoutMs) {
        return resume(state, now, "declined", "didn't accept the call");
      }
    }
    if ((state.pendingAsk || state.pendingDisclosure) && (state.phase === "ringing" || state.phase === "screening") &&
        ((event.quietForMs ?? 0) >= timing.askQuietMs || now - state.startedAt >= timing.askLimitMs)) {
      const line = state.pendingAsk || "I'm an AI assistant.";
      const next = { ...state, pendingAsk: null, pendingDisclosure: false, lastComfortAt: now };
      if (state.callerOffStream) return { state: next, commands: [] };
      const spoken = speak(next, line);
      const missing = state.pendingAsk ? /AI assistant/.test(line)
        ? "both asked this person to hold and told them that you are an AI assistant" : "asked this person to hold" : "told this person that you are an AI assistant";
      for (const cmd of spoken.commands) if (cmd.type === "commentary") cmd.content = `If you have not ${missing} yet: ${cmd.content} If you have, say nothing more.`;
      return spoken;
    }
    if (state.phase === "ringing") {
      const quiet = event.quietForMs ?? 0;
      const sinceComfort = state.lastComfortAt == null ? Infinity : now - state.lastComfortAt;
      if (quiet >= timing.comfortMs && sinceComfort >= timing.comfortMs) {
        const line = handoffWaitLine(state.principalName, state.comfortIndex,
          { thanks: state.source !== "hybrid" });
        let next = { ...state, comfortIndex: state.comfortIndex + 1, lastComfortAt: now };
        const spoken = speak(next, line);
        next = { ...spoken.state, comfortIndex: next.comfortIndex, lastComfortAt: now, phase: "ringing" };
        return { state: next, commands: spoken.commands };
      }
    }
    return { state, commands: [] };
  }

  return { state, commands: [] };
}
