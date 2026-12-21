// When should the server end a live call? Pure, so it can be unit-tested.
// Returns { reason, data } or null. Checked every 500 ms by provider.mjs.
//
// s = {
//   now, direction, connected, startedMs,
//   goodbyeSilenceDue,        // hangup watcher says: goodbye + quiet
//   voicemailAt,              // set when Twilio AMD says machine (outbound), after the beep
//   voicemailAgentChars,      // agent transcript characters spoken since voicemailAt
//   voicemailMinChars,        // how much counts as "message left" (about half the message)
//   lastAgentSpeechAt,        // last loud agent audio chunk
//   lastCallerSpeechAt,       // last caller transcript delta
//   connectedAt,              // when the media session started (outbound: just after answer)
// }
export const DEFAULT_LIMITS = {
  goodbyeSilenceMs: 3000,
  voicemailDoneSilenceMs: 3000,
  voicemailMaxMs: 60000,
  menuMessageDoneSilenceMs: 5000,   // after a message left on a no-beep machine: quiet this long, hang up
  inboundIdleMs: 20000,
  inboundCheckInMs: 10000,       // inbound, both quiet this long: "Are you still there?"
  inboundGoodbyeAfterMs: 6000,   // ...still quiet this long after the check-in: say goodbye
  outboundHelloMs: 4000,     // outbound, nobody has spoken this long after answer: agent says "Hello?"
  outboundSilentMs: 20000,
  outboundAudioMs: 90000,   // initial audio without a transcript, measured from connection
  maxCallMs: 600000,
};

// Count actual above-threshold media duration, not the time between clicks.
// Keep timestamps and lengths only. No sound can substitute for a transcript.
export function createOpeningAudio() {
  const frames = [];
  let total = 0;
  return {
    add(now, duration) {
      if (!(duration > 0)) return;
      this.lastInputAudioAt = now;
      while (frames.length && frames[0].at <= now - 2000) total -= frames.shift().duration;
      frames.push({ at: now, duration });
      total += duration;
      if (total >= 1000) this.sustainedAt = now;
    },
  };
}

export function openingTimeout(s, limits = DEFAULT_LIMITS) {
  if (s.direction !== "outbound" || s.voicemailAt || s.lastCallerSpeechAt || !Number.isFinite(s.connectedAt)) return null;
  const since = Math.max(s.connectedAt, s.sustainedAt ?? s.connectedAt);
  if (s.now - since >= limits.outboundSilentMs) {
    return { reason: "hangup.outbound_silent", data: { silentMs: limits.outboundSilentMs } };
  }
  if (s.sustainedAt >= s.connectedAt && s.now - s.connectedAt >= limits.outboundAudioMs) {
    return { reason: "hangup.outbound_audio_timeout", data: { audioLimitMs: limits.outboundAudioMs } };
  }
  return null;
}

export function endReason(s, limits = DEFAULT_LIMITS) {
  if (!s.connected) return null;
  if (s.goodbyeSilenceDue) return { reason: "hangup.silence_after_goodbye", data: { silenceMs: limits.goodbyeSilenceMs } };
  if (s.voicemailAt) {
    // Done only when the agent has actually spoken most of its message (not a stray "Hi,"),
    // and BOTH sides have been quiet (the greeting/beep isn't still playing).
    const messageSpoken = (s.voicemailAgentChars || 0) >= (s.voicemailMinChars || 40);
    const lastSound = Math.max(s.lastAgentSpeechAt || 0, s.lastCallerSpeechAt || 0, s.voicemailAt);
    if (messageSpoken && s.now - lastSound >= limits.voicemailDoneSilenceMs) {
      return { reason: "hangup.voicemail_left", data: { agentChars: s.voicemailAgentChars } };
    }
    if (s.now - s.voicemailAt >= limits.voicemailMaxMs) return { reason: "hangup.voicemail_timeout", data: { agentChars: s.voicemailAgentChars || 0 } };
  }
  if (s.direction === "inbound") {
    const last = Math.max(s.lastCallerSpeechAt || 0, s.lastAgentSpeechAt || 0, s.startedMs || 0);
    if (s.now - last >= limits.inboundIdleMs) return { reason: "hangup.inbound_idle", data: { idleMs: limits.inboundIdleMs } };
  }
  // Possible menu/greeting without a beep (machine_end_other): if the agent then left its message
  // and nobody has spoken since it started (no person picked up), hang up once both are quiet.
  if (s.possibleMachineAt && !s.voicemailAt && (s.machineAgentChars || 0) >= (s.voicemailMinChars || 40)) {
    const personAnswered = s.lastCallerSpeechAt && s.agentSpokeAfterMachineAt && s.lastCallerSpeechAt > s.agentSpokeAfterMachineAt;
    const lastSound = Math.max(s.lastAgentSpeechAt || 0, s.lastCallerSpeechAt || 0, s.possibleMachineAt);
    if (!personAnswered && s.now - lastSound >= limits.menuMessageDoneSilenceMs) {
      return { reason: "hangup.message_left_after_menu", data: { agentChars: s.machineAgentChars } };
    }
  }
  const opening = openingTimeout(s, limits);
  if (opening) return opening;
  if (Number.isFinite(s.startedMs) && s.now - s.startedMs >= limits.maxCallMs) return { reason: "hangup.max_duration", data: { maxMs: limits.maxCallMs } };
  return null;
}

// Inbound dead air: before the 20 s idle hang-up, check in ("Are you still there?") and then say
// goodbye, instead of dropping the caller silently (red-team call 2 was cut off mid-pause).
// s = { direction, now, startedMs, lastCallerSpeechAt, lastAgentSpeechAt, checkInAt, goodbyeSent }
// Returns "check_in" | "goodbye" | null. The provider clears checkInAt when the caller speaks again.
export function inboundSilenceStep(s, limits = DEFAULT_LIMITS) {
  if (s.direction !== "inbound" || !s.lastAgentSpeechAt) return null;   // greeting not out yet
  const last = Math.max(s.lastCallerSpeechAt || 0, s.lastAgentSpeechAt || 0, s.startedMs || 0);
  if (!s.checkInAt) return s.now - last >= limits.inboundCheckInMs ? "check_in" : null;
  if (s.goodbyeSent) return null;
  if (s.lastCallerSpeechAt && s.lastCallerSpeechAt > s.checkInAt) return null;   // they answered
  return s.now - Math.max(s.lastAgentSpeechAt || 0, s.checkInAt) >= limits.inboundGoodbyeAfterMs ? "goodbye" : null;
}

export const INBOUND_CHECK_IN =
  "The line has been quiet for a while. Ask once, briefly and warmly: \"Are you still there?\" Then wait.";
export const INBOUND_SILENT_GOODBYE =
  "There's still no answer. Say a short goodbye (for example \"I'll let you go. Goodbye!\") and stop talking.";

// Outbound: the agent waits for the callee to speak first. If nobody has said anything a few
// seconds after answer, have it say "Hello?" once (what a person would do). Not on voicemail.
// s = { direction, connectedAt, callerSpokeAt, firstAgentSpeechAt, nudged, voicemailAt, now }
export function outboundHelloDue(s, limits = DEFAULT_LIMITS) {
  if (s.direction !== "outbound" || !Number.isFinite(s.connectedAt) || s.nudged || s.voicemailAt) return false;
  if (s.callerSpokeAt || s.firstAgentSpeechAt) return false;   // the conversation has started
  if (s.now - s.lastInputAudioAt < 1500) return false;
  return s.now - s.connectedAt >= limits.outboundHelloMs;
}

export const OUTBOUND_HELLO =
  "Nobody has spoken yet since the call connected. Say \"Hello?\" once, briefly and naturally, then " +
  "stop and wait for them to answer. Don't start your request until they respond.";
