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
// }
export const DEFAULT_LIMITS = {
  goodbyeSilenceMs: 3000,
  voicemailDoneSilenceMs: 3000,
  voicemailMaxMs: 60000,
  inboundIdleMs: 20000,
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
  if (Number.isFinite(s.startedMs) && s.now - s.startedMs >= limits.maxCallMs) return { reason: "hangup.max_duration", data: { maxMs: limits.maxCallMs } };
  return null;
}
