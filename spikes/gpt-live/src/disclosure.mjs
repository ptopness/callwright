// Code-enforced AI disclosure (outbound). The prompt asks for "I'm an AI assistant."
// right after the ask, and to slip it in later if interrupted, but on a live test the
// callee cut in before it and the model never said it. So the server watches the
// agent's own transcript and, if the disclosure hasn't been said once the callee has
// spoken and the agent has been talking a few seconds, sends ONE nudge. Pure; tested.

const DISCLOSED = /\b(i'?m|i am|this is)\s+(an?\s+)?(ai|a\.i\.|artificial intelligence|automated|virtual)\b[^.?!]{0,20}\b(assistant|agent|system|caller)?/i;

export function hasDisclosed(agentText) {
  return DISCLOSED.test(String(agentText || "")) || /\bAI assistant\b/i.test(String(agentText || ""));
}

// s = { direction, connected, nudged, agentText, firstAgentSpeechAt, lastAgentSpeechAt, callerSpokeAt, now }
//
// Only judge once the agent has finished a turn (quiet for quietMs). The agent's transcript
// arrives seconds behind its audio: on the Hyatt Regency call the nudge fired 4.3 s into the
// opener, whose first words were "I'm an AI assistant", so the disclosure was said twice.
export function disclosureNudgeDue(s, { afterMs = 4000, quietMs = 2000 } = {}) {
  if (s.direction !== "outbound" || !s.connected || s.nudged) return false;
  if (hasDisclosed(s.agentText)) return false;
  if (!s.firstAgentSpeechAt || !s.callerSpokeAt) return false;       // conversation hasn't started
  if (s.lastAgentSpeechAt && s.now - s.lastAgentSpeechAt < quietMs) return false;   // still mid-turn
  return s.now - s.firstAgentSpeechAt >= afterMs;
}

export const DISCLOSURE_NUDGE =
  "You haven't said you're an AI assistant yet, and it's required. At the next natural pause, " +
  "work it in briefly and smoothly (e.g. \"and just so you know, I'm an AI assistant\"), then carry on. Say it once.";
