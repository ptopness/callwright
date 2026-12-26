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
//
// The press-1 briefing is private: only the owner hears who is calling and why.
// After they press 1, one introduction is spoken to both sides, then the
// assistant leaves.

import { PRESS_ONE, fallbackIntroLine, introductionInstruction } from "./handoff-brief.mjs";

function stayWithCaller(principalName) {
  const who = principalName || "The person you asked for";
  return `Stay in conversation with the caller. ${who} is being briefed on another line and cannot hear either of you. ` +
    `Keep talking with the caller about what they called for. Do not mention the briefing or say that the caller cannot hear it.`;
}

export const JOIN_MARK = "handoff-join";
export const BRIEFING_MARK = "handoff-briefing";
export const CALLER_HOLD_PATH = "/handoff/caller-hold";

export const HANDOFF_WAIT_MS = 6000;

export function handoffWaitLine(name, index) {
  const who = String(name || "").trim() || "the person you asked for";
  const lines = [`I'm still trying to reach ${who}.`, "Thanks for your patience.", "One more moment, please."];
  return lines[index % lines.length];
}

export const DEFAULT_HANDOFF_TIMING = {
  ringTimeoutMs: 45000,
  acceptTimeoutMs: 20000,
  introSilenceMs: 1500,
  introGiveUpMs: 8000,
  comfortMs: HANDOFF_WAIT_MS,
  // Quiet after the join line's audio before asking Twilio to confirm playback.
  markQuietMs: 400,
  markAckTimeoutMs: 8000,
  // Owner answered, but their media stream has not started.
  streamStartTimeoutMs: 8000,
};

export function connectingLine(name) {
  const who = String(name || "").trim() || "them";
  return `Connecting you to ${who} now.`;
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

// Owner's phone, after they answer. Bidirectional stream, no spoken prompt:
// the realtime voice asks them to press 1, and this socket carries that audio.
export function ownerStreamTwiml({ streamUrl, attemptId }) {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Connect><Stream url="${xmlEscape(streamUrl)}">` +
    `<Parameter name="attemptId" value="${xmlEscape(attemptId)}"/></Stream></Connect></Response>`;
}

// Both people, after the realtime voice has introduced them. No hold music,
// no beep, no <Say>. Leaving the caller's stream is what drops the assistant.
function conferenceAttrs({ statusCallback } = {}) {
  const attrs = [`beep="false"`, `startConferenceOnEnter="true"`, `endConferenceOnExit="true"`, `waitUrl=""`];
  if (statusCallback) {
    attrs.push(`statusCallback="${xmlEscape(statusCallback)}"`, `statusCallbackEvent="join"`, `statusCallbackMethod="POST"`);
  }
  return attrs.join(" ");
}

export function conferenceTwiml(name, { statusCallback } = {}) {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Dial><Conference ${conferenceAttrs({ statusCallback })}>${xmlEscape(name)}</Conference></Dial></Response>`;
}

// Spoken only when the realtime session cannot. A line that is not the final
// conference redirect must keep the call up: Twilio hangs up when the document ends.
export function fallbackSayTwiml(line, { conferenceName: name, holdUrl, statusCallback } = {}) {
  const say = `<Say>${xmlEscape(line)}</Say>`;
  const rest = name
    ? `<Dial><Conference ${conferenceAttrs({ statusCallback })}>${xmlEscape(name)}</Conference></Dial>`
    : `<Redirect method="POST">${xmlEscape(holdUrl || "")}</Redirect>`;
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${say}${rest}</Response>`;
}

function conferenceStatusUrl(state) {
  const hold = String(state.holdUrl || "");
  const origin = hold.replace(/\/handoff\/caller-hold$/, "");
  if (!origin || origin === hold) return "";
  return `${origin}/handoff/conference?attempt=${encodeURIComponent(state.attemptId || "")}`;
}

export function ownerScreenFallbackTwiml(actionUrl) {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Gather numDigits="1" timeout="20" action="${xmlEscape(actionUrl)}" method="POST"><Say>A caller is holding. ${PRESS_ONE}</Say></Gather></Response>`;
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
  return phase === "ringing" || phase === "screening" || phase === "introducing" || phase === "bridging";
}

// The caller's session is muted only when the same voice is speaking the
// briefing. A separate briefing session leaves the caller in conversation.
export function callerMuted(state) {
  return state?.phase === "screening" && !state.briefingHeard && !state.privateBriefing && !state.fallbackScreen;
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
    ? "The connection was unsuccessful. Thank the person briefly and use end_call now. Do not offer a message, another call or a retry."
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

// Ask to move both legs. Bridged is committed only after both updates succeed.
function bridge(state, now, { sayLine, awaitOwnerJoin = false } = {}) {
  const name = conferenceName(state.attemptId);
  // The Gather response is the owner's only redirect. Its join callback confirms
  // that leg before the caller is moved and the rule is consumed.
  const statusCallback = conferenceStatusUrl(state);
  const ownerTwiml = sayLine
    ? fallbackSayTwiml(sayLine, { conferenceName: name, statusCallback })
    : conferenceTwiml(name, { statusCallback });
  const callerTwiml = sayLine
    ? fallbackSayTwiml(sayLine, { conferenceName: name, statusCallback })
    : conferenceTwiml(name, { statusCallback });
  return {
    state: { ...state, phase: "bridging", awaitOwnerJoin, bridgeStartedAt: now, ownerJoined: false },
    commands: [
      { type: "owner_twiml", twiml: ownerTwiml, bridge: true, fallback: Boolean(sayLine) },
      { type: "caller_twiml", twiml: callerTwiml, bridge: true, fallback: Boolean(sayLine), line: sayLine },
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
    holdUrl,
    callerOffStream: false,
    ownerPickedUpAt: null,
    screeningStartedAt: null,
    introPromptedAt: null,
    introRetried: false,
    briefingLine: "",
    introductionLine: "",
    briefingHeard: false,
    fallbackScreen: false,
    briefingLineSeenAt: null,
    briefingAudioPendingAt: null,
    briefingAudioAt: null,
    briefingMarkSent: false,
    briefingMarkSentAt: null,
    acceptPending: false,
    joinLineSeenAt: null,
    joinAudioPendingAt: null,
    joinAudioAt: null,
    markSent: false,
    markSentAt: null,
    joinMarkGeneration: 0,
    callerJoinAck: false,
    ownerJoinAck: false,
    joinPlayed: false,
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
    resumed_message_taking: state.source !== "hybrid" && (state.phase === "resumed" || state.phase === "failed"),
    retryable: state.phase === "failed",
    terminal,
  };
}

function beginIntroduction(state, now) {
  if (state.realtimeAlive && !state.callerOffStream) {
    return {
      state: {
        ...state, phase: "introducing", introPromptedAt: now, briefingHeard: true,
        joinLineSeenAt: null, joinAudioAt: null, markSent: false, callerJoinAck: false, ownerJoinAck: false, joinPlayed: false,
      },
      commands: [{ type: "commentary", content: introductionInstruction(state.principalName) }],
    };
  }
  // The caller can no longer produce a realtime introduction or a playback mark.
  // Say the one-line intro and join now, instead of holding and saying it again.
  return bridge(
    { ...state, briefingHeard: true, realtimeAlive: false, callerOffStream: true },
    now,
    { sayLine: fallbackIntroLine(state.principalName) },
  );
}

function finishBriefing(state, now) {
  const next = { ...state, briefingHeard: true };
  if (next.acceptPending) return beginIntroduction(next, now);
  return { state: next, commands: [] };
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
    if (!event.alreadySpoken) {
      const line = state.source === "hybrid" && event.hybridOpening;
      const spoken = speak(next, line || connectingLine(state.principalName));
      next = spoken.state;
      commands.push(...spoken.commands);
    }
    if (next.realtimeAlive && !next.callerOffStream) commands.push({ type: "commentary", content: keepCompanyInstruction(state.principalName) });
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
    return { state: freeze({ ...state, phase: "resumed", outcome: state.outcome || "no_answer" }, now), commands: [{ type: "hangup_owner" }] };
  }

  // The media websocket closed. The telephone call is still up unless caller_left
  // already ran. Hold, or finish the introduction with <Say>, and leave the owner leg.
  if (event.type === "caller_media_lost") {
    if (!["ringing", "screening", "introducing"].includes(state.phase)) return { state, commands: [] };
    if (state.callerOffStream && state.phase !== "introducing") return { state, commands: [] };
    const dead = { ...state, realtimeAlive: false };
    if (state.phase === "introducing") {
      return bridge({ ...dead, callerOffStream: true }, now, { sayLine: fallbackIntroLine(state.principalName) });
    }
    if (state.phase === "screening" && !state.briefingHeard && !state.fallbackScreen && !event.keepBriefing) {
      return reduceHandoff(dead, { type: "screen_fallback", holdCaller: true, now });
    }
    return reduceHandoff(dead, { type: "caller_hold", now });
  }

  if (event.type === "caller_off_stream") {
    return { state: { ...state, callerOffStream: true, realtimeAlive: false }, commands: [] };
  }

  if (event.type === "owner_picked_up") {
    if (state.phase !== "ringing" || state.ownerPickedUpAt) return { state, commands: [] };
    return { state: { ...state, ownerPickedUpAt: now }, commands: [] };
  }

  if (event.type === "owner_answered") {
    if (state.phase !== "ringing") return { state, commands: [] };
    const next = {
      ...state, phase: "screening", screeningStartedAt: now, briefingHeard: false, acceptPending: false, privateBriefing: false,
    };
    if (state.realtimeAlive && !state.callerOffStream) {
      return {
        state: { ...next, privateBriefing: true },
        commands: [
          { type: "private_briefing" },
          { type: "caller_instruction", content: stayWithCaller(state.principalName) },
        ],
      };
    }
    // No realtime briefing, so there is no playback mark to wait for.
    return { state: { ...next, fallbackScreen: true }, commands: [{ type: "owner_screen_fallback", fallback: true }] };
  }

  if (event.type === "screen_fallback") {
    if (state.phase !== "screening" || state.briefingHeard || state.fallbackScreen) return { state, commands: [] };
    let next = { ...state, fallbackScreen: true, privateBriefing: false, screeningStartedAt: now };
    const commands = [{ type: "owner_screen_fallback", fallback: true }];
    if (event.holdCaller) {
      next = { ...next, realtimeAlive: false, callerOffStream: true };
      if (state.holdUrl) {
        commands.push({
          type: "caller_twiml", fallback: true,
          twiml: fallbackSayTwiml("Thanks for holding. Just a moment.", { holdUrl: state.holdUrl }),
          line: "Thanks for holding. Just a moment.",
        });
      }
    }
    if (next.acceptPending) {
      if (!next.realtimeAlive || next.callerOffStream) {
        return bridge({ ...next, briefingHeard: true }, now, { sayLine: fallbackIntroLine(state.principalName) });
      }
      return beginIntroduction(next, now);
    }
    return { state: next, commands };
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

  if (event.type === "gather_accept") {
    // This digit arrived on the fallback Gather, which never plays a briefing mark.
    if (state.phase !== "screening") return { state, commands: [] };
    return bridge({ ...state, fallbackScreen: true, briefingHeard: true }, now, {
      sayLine: fallbackIntroLine(state.principalName),
      awaitOwnerJoin: true,
    });
  }

  if (event.type === "dtmf") {
    if (event.digit === "2" && state.source === "hybrid" && state.phase === "screening") {
      return resume(state, now, "declined", "is unavailable");
    }
    if (event.digit !== "1" || state.phase !== "screening") return { state, commands: [] };
    // The Gather fallback has no briefing audio and no playback mark. Press 1 joins now.
    if (state.fallbackScreen) {
      return bridge({ ...state, briefingHeard: true }, now, { sayLine: fallbackIntroLine(state.principalName) });
    }
    // Press 1 during the private briefing: remember it, and introduce both sides
    // only after that briefing has finished, so the caller never hears it.
    if (!state.briefingHeard) return { state: { ...state, acceptPending: true }, commands: [] };
    return beginIntroduction(state, now);
  }

  if (event.type === "briefing_line") {
    if (state.phase !== "screening" || state.briefingLineSeenAt) return { state, commands: [] };
    const next = { ...state, briefingLineSeenAt: now };
    // The last speech chunk can arrive before this transcript. That chunk still belongs to the line.
    if (next.briefingAudioAt == null && state.briefingAudioPendingAt != null) next.briefingAudioAt = state.briefingAudioPendingAt;
    return { state: next, commands: [] };
  }

  if (event.type === "join_line") {
    if (state.phase !== "introducing" || state.joinLineSeenAt) return { state, commands: [] };
    const next = { ...state, joinLineSeenAt: now };
    if (next.joinAudioAt == null && state.joinAudioPendingAt != null) next.joinAudioAt = state.joinAudioPendingAt;
    return { state: next, commands: [] };
  }

  if (event.type === "intro_open") {
    if (state.phase !== "introducing") return { state, commands: [] };
    return {
      state: { ...state, joinLineSeenAt: null, joinAudioPendingAt: null, joinAudioAt: null, markSent: false, callerJoinAck: false, ownerJoinAck: false },
      commands: [],
    };
  }

  if (event.type === "agent_audio") {
    // The caller keeps talking during the private briefing. That audio is not the briefing.
    if (event.source === "caller" && state.phase === "screening" && state.privateBriefing && !state.briefingHeard) {
      // The caller is still talking. That keeps the introduction from using this utterance, and it is not the briefing.
      return { state: { ...state, lastAgentAudioAt: now }, commands: [] };
    }
    // Audio still playing from before the introduction is not the introduction.
    if (event.source === "carryover") return { state: { ...state, lastAgentAudioAt: now }, commands: [] };
    const next = { ...state, lastAgentAudioAt: now };
    if (state.phase === "screening" && !state.briefingHeard) {
      if (state.briefingLineSeenAt != null && now >= state.briefingLineSeenAt) next.briefingAudioAt = now;
      else next.briefingAudioPendingAt = now;
    }
    // Only audio for the introduction's own words. Earlier caller-session speech does not count.
    if (state.phase === "introducing") {
      if (state.joinLineSeenAt != null && now >= state.joinLineSeenAt) {
        next.joinAudioAt = now;
        // Marks queued during an earlier pause belong to audio that is no longer the end.
        if (state.markSent && !state.joinPlayed) {
          next.markSent = false;
          next.markSentAt = null;
          next.callerJoinAck = false;
          next.ownerJoinAck = false;
        }
      } else next.joinAudioPendingAt = now;
    }
    return { state: next, commands: [] };
  }

  if (event.type === "playback_ack") {
    if (event.name === BRIEFING_MARK && state.phase === "screening" && state.briefingMarkSent && event.source !== "caller") {
      return finishBriefing(state, now);
    }
    if (state.phase !== "introducing" || !state.markSent || event.name !== JOIN_MARK) return { state, commands: [] };
    if (event.generation != null && event.generation !== state.joinMarkGeneration) return { state, commands: [] };
    const fromOwner = event.source === "owner";
    const callerJoinAck = state.callerJoinAck || !fromOwner;
    const ownerJoinAck = state.ownerJoinAck || fromOwner;
    const next = { ...state, callerJoinAck, ownerJoinAck };
    if (callerJoinAck && ownerJoinAck) return bridge({ ...next, joinPlayed: true }, now);
    return { state: next, commands: [] };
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
    const duringIntro = state.phase === "introducing" || state.phase === "bridging";
    const outcome = status === "busy" ? "busy"
      : status === "failed" ? "failed"
        : (state.phase === "screening" || duringIntro) ? "declined"
          : "no_answer";
    const why = outcome === "busy" ? "is on another call"
      : duringIntro ? "hung up before you were connected"
        : outcome === "declined" ? "didn't accept the call"
          : "didn't pick up";
    return resume(state, now, outcome, why);
  }

  if (event.type === "tick") {
    const timing = state.timing;
    if (state.phase === "bridging") {
      if (state.awaitOwnerJoin && !state.ownerJoined && state.bridgeStartedAt != null &&
        now - state.bridgeStartedAt >= timing.markAckTimeoutMs) {
        return resume(state, now, "failed", "could not be connected");
      }
      return { state, commands: [] };
    }
    if (state.phase === "ringing" && state.ownerPickedUpAt && now - state.ownerPickedUpAt >= timing.streamStartTimeoutMs) {
      return resume(state, now, "failed", "could not be connected");
    }
    if (state.phase === "ringing" && state.startedAt != null && now - state.startedAt >= timing.ringTimeoutMs) {
      return resume(state, now, "no_answer", "didn't pick up");
    }
    if (state.phase === "screening") {
      const sinceBriefing = state.briefingAudioAt == null ? Infinity : now - state.briefingAudioAt;
      if (state.briefingAudioAt && !state.briefingMarkSent && sinceBriefing >= timing.markQuietMs) {
        return {
          state: { ...state, briefingMarkSent: true, briefingMarkSentAt: now },
          commands: [{ type: "send_mark", name: BRIEFING_MARK, target: "owner" }],
        };
      }
      if (state.briefingMarkSent && !state.briefingHeard && now - state.briefingMarkSentAt >= timing.markAckTimeoutMs) {
        return finishBriefing(state, now);
      }
      if (state.acceptPending && state.briefingHeard) return beginIntroduction(state, now);
      if (state.acceptPending) {
        // Phil already pressed 1. Never decline that. If playback is never confirmed, go on without it.
        const limit = timing.acceptTimeoutMs + timing.markAckTimeoutMs;
        return state.screeningStartedAt != null && now - state.screeningStartedAt >= limit
          ? finishBriefing(state, now) : { state, commands: [] };
      }
      if (state.screeningStartedAt != null && now - state.screeningStartedAt >= timing.acceptTimeoutMs) {
        return resume(state, now, "declined", "didn't accept the call");
      }
    }
    if (state.phase === "introducing") {
      const sincePrompt = state.introPromptedAt == null ? 0 : now - state.introPromptedAt;
      const sinceJoin = state.joinAudioAt == null ? Infinity : now - state.joinAudioAt;
      if (state.joinPlayed) return bridge(state, now);
      if (state.joinAudioAt && !state.markSent && sinceJoin >= timing.markQuietMs) {
        const generation = (state.joinMarkGeneration || 0) + 1;
        return {
          state: { ...state, markSent: true, markSentAt: now, joinMarkGeneration: generation, callerJoinAck: false, ownerJoinAck: false },
          commands: [
            { type: "send_mark", name: JOIN_MARK, target: "caller", generation },
            { type: "send_mark", name: JOIN_MARK, target: "owner", generation },
          ],
        };
      }
      if (state.markSent && state.markSentAt != null && now - state.markSentAt >= timing.markAckTimeoutMs) {
        return bridge(state, now, { sayLine: fallbackIntroLine(state.principalName) });
      }
      // A transcript with no audio, or no audio at all, still hits this deadline.
      if (!state.markSent && sincePrompt >= timing.introGiveUpMs) {
        if (!state.introRetried && state.realtimeAlive && !state.callerOffStream) {
          const next = { ...state, introRetried: true, introPromptedAt: now };
          return { state: next, commands: [{ type: "commentary", content: introductionInstruction(state.principalName) }] };
        }
        return bridge(state, now, { sayLine: fallbackIntroLine(state.principalName) });
      }
    }
    if (state.phase === "ringing" && !state.ownerPickedUpAt) {
      const quiet = event.quietForMs ?? 0;
      const sinceComfort = state.lastComfortAt == null ? Infinity : now - state.lastComfortAt;
      if (quiet >= timing.comfortMs && sinceComfort >= timing.comfortMs) {
        const line = handoffWaitLine(state.principalName, state.comfortIndex);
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
