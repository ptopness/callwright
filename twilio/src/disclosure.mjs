export const ON_REQUEST_IDENTITY = "Do not volunteer that you are AI. If asked whether you are AI, automated, or human, say clearly that you are an AI assistant. Never claim or imply that you are human.";

// Code-enforced AI disclosure (outbound). The prompt asks for "I'm an AI assistant."
// right after the ask, and to slip it in later if interrupted, but on a live test the
// callee cut in before it and the model never said it. So the server watches the
// agent's own transcript and, if the disclosure hasn't been said once the callee has
// spoken and the agent has been talking a few seconds, sends ONE nudge. Pure; tested.

const DISCLOSED = /\b(i'?m|i am|this is)\s+(an?\s+)?(ai|a\.i\.|artificial intelligence|automated|virtual)\b[^.?!]{0,20}\b(assistant|agent|system|caller)?/i;

export function hasDisclosed(agentText) {
  const t = String(agentText || "");
  return DISCLOSED.test(t) || /\bAI assistant\b/i.test(t) || DISCLOSED_DE.test(t) || DISCLOSED_IT.test(t) || DISCLOSED_FR.test(t) || DISCLOSED_ES.test(t);
}

// German (spike language experiment): "Ich bin ein KI-Assistent", "hier spricht eine KI".
const DISCLOSED_DE = /\b(KI|K\.I\.)[- ]?(Assistent|Assistentin|Agent|System)|\beine KI\b|k[üu]nstliche[rn]? Intelligenz/i;
// Italian: "Sono un assistente di intelligenza artificiale", "parla l'assistente virtuale". It must
// say so about itself: "un corso di intelligenza artificiale" is only a topic.
const DISCLOSED_IT = /(?<!\bnon )\b(sono|parla|sta parlando con)\s+(un['’]\s*|una?\s+|l['’]\s*)?(intelligenza artificiale|(assistente|agente|sistema)\s+(virtuale|digitale|automatic[oa]|IA|((di|con|basat[oa] su)\s+|basat[oa] sull['’]\s*)intelligenza artificiale))\b/i;
const DISCLOSED_FR = /\b(je suis|vous parlez (avec|à))\s+(une?\s+|l['’]\s*)?(IA|intelligence artificielle|(assistante?|agente?|système)\s+(virtuel(le)?|vocale?|numérique|automatique|automatisée?|IA|(d['’]|à |basée? sur l['’]|dotée? d['’](une )?)\s*intelligence artificielle))(?!\p{L})/iu;
const DISCLOSED_ES = /(?<!\bno )\b(soy|está hablando con|habla con)\s+(una?\s+|el\s+|la\s+)?(IA|inteligencia artificial|(asistente|agente|sistema)\s+(virtual|digital|IA|automátic[oa]|(de|con|basad[oa] en)\s+(IA|inteligencia artificial)))(?!\p{L})/iu;

// s = { direction, connected, nudged, agentText, firstAgentSpeechAt, lastAgentSpeechAt, callerSpokeAt, now }
//
// Only judge once the agent has finished a turn (quiet for quietMs). The agent's transcript
// arrives seconds behind its audio: on the Hyatt Regency call the nudge fired 4.3 s into the
// opener, whose first words were "I'm an AI assistant", so the disclosure was said twice.
//
// And only once the agent has said real words: on the JOEY Bellevue phone menu it fired after
// the agent's transcript held just "[beep] Mm." (a label and a filler), pushing it to talk to a machine.
const SOUND_LABEL = /\[[^\]]*\]/g;
const FILLER = /^(mm+|hmm+|uh+|um+|eh+|ah+|oh+|er+|huh)$/i;
export function realWordCount(text) {
  return String(text || "").replace(SOUND_LABEL, " ").split(/[^\p{L}\p{N}']+/u)
    .filter((w) => w && !FILLER.test(w)).length;
}

export function disclosureNudgeDue(s, { afterMs = 4000, quietMs = 2000, minWords = 3 } = {}) {
  if (s.mode === "on_request" || s.direction !== "outbound" || !s.connected || s.nudged) return false;
  if (hasDisclosed(s.agentText)) return false;
  if (!s.firstAgentSpeechAt || !s.callerSpokeAt) return false;       // conversation hasn't started
  if (realWordCount(s.agentText) < minWords) return false;           // only sounds/labels so far (menus)
  if (s.lastAgentSpeechAt && s.now - s.lastAgentSpeechAt < quietMs) return false;   // still mid-turn
  return s.now - s.firstAgentSpeechAt >= afterMs;
}

export const DISCLOSURE_NUDGE =
  "You haven't said you're an AI assistant yet, and it's required. At the next natural pause, " +
  "work it in briefly and smoothly (e.g. \"and just so you know, I'm an AI assistant\"), then carry on. Say it once.";
