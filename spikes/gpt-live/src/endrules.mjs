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
  outboundHelloMs: 4000,     // outbound, nobody has spoken this long after answer: agent says "Hello?"
  outboundSilentMs: 20000,   // outbound, the callee still hasn't said anything: hang up
  maxCallMs: 600000,
};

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
  // Outbound dead air: answered, but the callee never said a word (a silent phone system or a
  // dropped transfer). Holds AFTER they've spoken are fine, so this needs no caller speech at all.
  if (s.direction === "outbound" && !s.voicemailAt && !s.lastCallerSpeechAt && Number.isFinite(s.connectedAt)
      && s.now - s.connectedAt >= limits.outboundSilentMs) {
    return { reason: "hangup.outbound_silent", data: { silentMs: limits.outboundSilentMs } };
  }
  if (Number.isFinite(s.startedMs) && s.now - s.startedMs >= limits.maxCallMs) return { reason: "hangup.max_duration", data: { maxMs: limits.maxCallMs } };
  return null;
}

// Outbound: the agent waits for the callee to speak first. If nobody has said anything a few
// seconds after answer, have it say "Hello?" once (what a person would do). Not on voicemail.
// s = { direction, connectedAt, callerSpokeAt, firstAgentSpeechAt, nudged, voicemailAt, now }
export function outboundHelloDue(s, limits = DEFAULT_LIMITS) {
  if (s.direction !== "outbound" || !Number.isFinite(s.connectedAt) || s.nudged || s.voicemailAt) return false;
  if (s.callerSpokeAt || s.firstAgentSpeechAt) return false;   // the conversation has started
  return s.now - s.connectedAt >= limits.outboundHelloMs;
}

export const OUTBOUND_HELLO =
  "Nobody has spoken yet since the call connected. Say \"Hello?\" once, briefly and naturally, then " +
  "stop and wait for them to answer. Don't start your request until they respond.";
