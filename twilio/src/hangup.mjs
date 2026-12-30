// Goodbye + silence hang-up (spike workaround for finding: GPT-Live never
// delegated, so the end_call tool was unreachable).
//
// Once the AGENT has said a goodbye, hang up after `silenceMs` with no audio
// from the agent and no transcript from the callee. A callee "bye-bye" / "yep"
// does not cancel it; a substantive reply (new words beyond pleasantries) does.
// Never fires on silence alone, so holds are safe.

const GOODBYE = /\b(good ?bye|bye(-bye)?|have a (great|good|nice|wonderful|lovely) (day|evening|night|weekend|one)|take care(?! of\b(?! yoursel(?:f|ves)\b)))\b|auf wiederh[öo]ren|auf wiedersehen|tsch[üu]ss?\b|sch[öo]nen (tag|abend|feierabend|wochenende)|\b(arrivederci|arrivederla|buona (giornata|serata|notte)|buon (fine settimana|weekend|proseguimento))\b/i;

// Words that make up pleasantries/acks; anything else counts as substance.
const ACK_WORDS = new Set([
  "yep", "yeah", "yes", "yup", "ok", "okay", "sure", "thanks", "thank", "you", "bye", "goodbye",
  "good", "too", "have", "a", "great", "nice", "day", "one", "take", "care", "cheers", "alright",
  "all", "right", "perfect", "no", "problem", "mm", "mhm", "uh", "um", "see", "ya", "later",
  "same", "to", "and", "so", "much", "welcome", "evening", "night", "weekend", "lovely", "wonderful",
  // German pleasantries (spike language experiment)
  "ja", "jo", "danke", "dankeschön", "schön", "bitte", "gerne", "gern", "tschüss", "tschüs", "auf",
  "wiederhören", "wiedersehen", "ihnen", "auch", "gleichfalls", "ebenfalls", "einen", "schönen", "tag",
  "abend", "alles", "gute", "klar", "genau", "super", "prima",
  // Italian pleasantries. "Buonasera" and "salve" also open a call, so they aren't goodbyes above.
  "sì", "si", "grazie", "mille", "prego", "certo", "perfetto", "va", "bene", "d'accordo", "di", "nulla", "niente",
  "buona", "buon", "giornata", "serata", "buongiorno", "buonasera", "altrettanto", "anche", "lei", "voi", "ciao",
  "salve", "arrivederci", "arrivederla",
]);

// The goodbye has to close the utterance. A question or a longer explanation
// after it means the agent is still talking.
const MAX_WORDS_AFTER_GOODBYE = 12;

export function isGoodbye(text) {
  const matches = [...String(text || "").replace(/\s+/g, " ").matchAll(new RegExp(GOODBYE.source, "gi"))];
  const last = matches.at(-1);
  if (!last) return false;
  const rest = last.input.slice(last.index + last[0].length);
  return !rest.includes("?") && rest.split(/\s+/).filter(Boolean).length <= MAX_WORDS_AFTER_GOODBYE;
}

// Whole Italian closings whose words ("settimana", "ringrazio") mean something on their own.
const CLOSING_IT = /\bla ringrazio\b|\bbuon[ao]? (giornata|serata|notte|fine settimana|weekend|lavoro|proseguimento)\b|\bnon c'è (di che|problema)(?!\p{L})/gu;

export function isSubstantive(text) {
  const words = String(text || "").toLowerCase().replace(/’/g, "'").replace(CLOSING_IT, " ").replace(/[^\p{L}0-9'\s-]/gu, " ").split(/[\s-]+/).filter(Boolean);
  if (words.includes("non")) return true;   // "No, non va bene" is a correction, not an ack
  return words.filter((w) => !ACK_WORDS.has(w)).length >= 2;
}

export function createHangupWatcher({ silenceMs = 5000 } = {}) {
  let agentRun = "";        // agent text since the callee last spoke
  let goodbyeAt = null;     // when the agent's goodbye was detected
  let userSinceGoodbye = "";
  let lastActivity = null;  // last agent audio or callee transcript
  let fired = false;

  // Judge the reply only once the callee pauses or the agent answers. Transcripts arrive in
  // pieces, and "Non" alone looks like a correction until "c'è di che, buona serata" follows.
  function resumeIfSubstantive() {
    if (goodbyeAt === null || !isSubstantive(userSinceGoodbye)) return;
    goodbyeAt = null;      // the conversation continues
    userSinceGoodbye = "";
    agentRun = "";
  }

  return {
    onAgentText(delta, t) {
      resumeIfSubstantive();
      agentRun += delta;
      if (!isGoodbye(agentRun)) goodbyeAt = null;   // "take care" became "take care of that"
      else if (goodbyeAt === null) {
        goodbyeAt = t;
        userSinceGoodbye = "";
      }
    },
    onAgentAudio(t) {
      lastActivity = t;
    },
    onUserText(delta, t) {
      lastActivity = t;
      if (goodbyeAt !== null) {
        userSinceGoodbye += delta;
      } else {
        agentRun = "";
      }
    },
    shouldHangUp(t) {
      if (fired || goodbyeAt === null || lastActivity === null) return false;
      if (t - lastActivity >= silenceMs) {
        resumeIfSubstantive();
        if (goodbyeAt === null) return false;
        fired = true;
        return true;
      }
      return false;
    },
    state() {
      return { goodbyeAt: isSubstantive(userSinceGoodbye) ? null : goodbyeAt, lastActivity, fired };
    },
  };
}
