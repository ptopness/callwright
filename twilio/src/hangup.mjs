// Goodbye + silence hang-up (spike workaround for finding: GPT-Live never
// delegated, so the end_call tool was unreachable).
//
// Once the AGENT has said a goodbye, hang up after `silenceMs` with no audio
// from the agent and no transcript from the callee. A callee "bye-bye" / "yep"
// does not cancel it; a substantive reply (new words beyond pleasantries) does.
// Never fires on silence alone, so holds are safe.

const GOODBYE = /\b(good ?bye|bye(-bye)?|have a (great|good|nice|wonderful|lovely) (day|evening|night|weekend|one)|take care(?! of\b(?! yoursel(?:f|ves)\b)))\b|auf wiederh[öo]ren|auf wiedersehen|tsch[üu]ss?\b|sch[öo]nen (tag|abend|feierabend|wochenende)|\b(arrivederci|arrivederla|buona (giornata|serata|notte)|buon (fine settimana|weekend|proseguimento))\b|(?<!\p{L})(au revoir|à bientôt|(bon(ne)?|excellente) (journée|soirée|nuit|fin (de (journée|semaine)|d'après-midi)|après-midi|week-?end|continuation)|adi[óo]s|hasta (luego|pronto)|(tenga|pase) (un |una )?(muy )?(buen|buena|feliz|excelente) (día|tarde|noche|fin de semana)|buen fin de semana|(gracias|adi[óo]s|amable)[\s,.!]+(muy )?buenas (tardes|noches))(?!\p{L})/iu;

// Words that make up pleasantries/acks; anything else counts as substance.
const ACK_WORDS = new Set([
  "yep", "yeah", "yes", "yup", "ok", "okay", "sure", "thanks", "thank", "you", "bye", "goodbye",
  "good", "too", "have", "a", "great", "nice", "day", "one", "take", "care", "cheers", "alright",
  "all", "right", "perfect", "no", "problem", "mm", "mhm", "uh", "um", "see", "ya", "later",
  "same", "to", "and", "so", "much", "welcome", "evening", "night", "weekend", "lovely", "wonderful",
  // German pleasantries (spike language experiment)
  "ja", "jo", "nein", "danke", "dankeschön", "schön", "bitte", "gerne", "gern", "tschüss", "tschüs", "auf",
  "wiederhören", "wiedersehen", "ihnen", "auch", "gleichfalls", "ebenfalls", "einen", "schönen", "tag",
  "abend", "alles", "gute", "klar", "gut", "genau", "super", "prima",
  // Italian pleasantries. "Buonasera" and "salve" also open a call, so they aren't goodbyes above.
  "sì", "si", "grazie", "mille", "prego", "certo", "perfetto", "va", "bene", "d'accordo", "di", "nulla", "niente",
  "buona", "buon", "giornata", "serata", "buongiorno", "buonasera", "altrettanto", "anche", "lei", "voi", "ciao",
  "salve", "arrivederci", "arrivederla",
  // French and Spanish pleasantries
  "oui", "ouais", "non", "merci", "beaucoup", "bien", "très", "parfait", "d'accord", "entendu", "également", "pareillement", "bonjour", "madame", "monsieur",
  "sí", "claro", "vale", "gracias", "muchas", "muy", "perfecto", "igualmente", "adiós", "adios", "hola", "señor", "señora", "chao",
]);

// The goodbye has to close the utterance. A question or a longer explanation
// after it means the agent is still talking.
const MAX_WORDS_AFTER_GOODBYE = 12;

export function isGoodbye(text) {
  const matches = [...String(text || "").replace(/\s+/g, " ").matchAll(new RegExp(GOODBYE.source, "giu"))];
  const last = matches.at(-1);
  if (!last) return false;
  const rest = last.input.slice(last.index + last[0].length);
  return !rest.includes("?") && rest.split(/\s+/).filter(Boolean).length <= MAX_WORDS_AFTER_GOODBYE;
}

// "That's all", "agreed": closings only as a whole clause. "Non è tutto" and "das ist alles falsch" say more.
const WHOLE_CLAUSE = "(?<!(?:non|no|nicht|pas) )(?:(?:das ist |ist )?(?:alles )?in ordnung|das (?:ist alles|war's|wars)|(?:è|e) tutto|c'est (?:noté|bon|parfait|gentil|tout)|eso es todo|de acuerdo)" +
  "(?=\\s*(?:[,.!;]|$|(?:danke|vielen|dann|und|auf|tschüss|grazie|allora|arrivederci|merci|alors|et|au|bonne|gracias|muchas|pues|y|adiós|hasta|que)(?!\\p{L})))";

// Whole closings whose words ("settimana", "tarde", "ringrazio") mean something on their own.
const CLOSINGS = new RegExp("(?<!\\p{L})(" + [
  // German. "kein" and "noch" alone also open real replies ("kein Zimmer mehr"), so only whole phrases count.
  "(gar |überhaupt )?kein problem", "keine ursache", "nichts zu danken", "nicht dafür", "macht nichts",
  "((ich )?wünsche? (ich )?(ihnen )?)?((auch|noch) )?(einen |ein )?(sch[öo]nen?|guten?) (tag|abend|nachmittag|feierabend|wochenende|woche)( noch)?",
  "(das )?wünsche? (ich |wir )?(ihnen )?(auch|ebenfalls)", "(vielen|herzlichen|besten) dank", "auf wiederh[öo]ren", "auf wiedersehen", "bis (dann|bald)",
  // Italian
  "la ringrazio", "buon[ao]? (giornata|serata|notte|fine settimana|weekend|lavoro|proseguimento)", "non c'è (di che|problema)",
  // French
  "je vous (en prie|remercie)", "(je )?vous souhaite( une| un)?( très)?", "avec plaisir", "(bon(ne)?|excellente) (journée|soirée|nuit|fin (de (journée|semaine)|d'après-midi)|après-midi|week-?end|continuation)", "au revoir", "à bientôt",
  "(il n'y a )?pas de (soucis?|problèmes?|quoi)", "de rien", "(à )?vous (aussi|de même)", "(merci |c'est moi )?à vous",
  "c'est moi( qui vous remercie|(?=[\\s.!]*$))",
  // Spanish
  "(que )?(tenga|pase) (un |una )?(muy )?(buen|buena|feliz|excelente) (día|tarde|noche|fin de semana)", "(muy )?buen[ao]?s? (días?|tardes?|noches?|fin de semana)",
  "hasta (luego|pronto)", "no hay (de qué|problema)", "no (es|pasa) nada", "no se preocupe", "(con )?(mucho )?gusto", "de nada", "a (usted|ustedes)", "un saludo",
  WHOLE_CLAUSE,
].join("|") + ")(?!\\p{L})", "gu");

// A correction made of words that otherwise only acknowledge: "non va bene", "no está bien", "c'est pas bon", "nicht gut".
const CORRECTION = /(?<!\p{L})(non (?!(non|merci|rien|madame|monsieur|c'est)(?!\p{L}))\p{L}|no (me|le|les|nos|te|se|lo|la)(?!\p{L})|no (está|estoy|estamos|son|podemos|quiero|queremos|sé|sabemos|tenemos|es|va|puede|puedo|tengo|hay)(?!\p{L})|pas(?!\p{L})|nicht(?!\p{L}))/u;

// "Non, demain", "No, no, mañana", "Nein, morgen": one new word is enough after a "no". The bare
// English and Spanish "no" needs punctuation, and "No, that's all" or "Non, rien" adds nothing new.
const NEGATED_VALUE = /(?<!\p{L})(?:(?:non|nein)[\s,.;:!-]+|no\s*[,.;:!-]\s*)(?:(?:non|nein|no)[\s,.;:!-]+)*(?!(?:non|nein|no|rien|merci|c'est|nada|nichts|you're|you|that's|it's|i'm|we're|worries)(?![\p{L}']))([\p{L}0-9'-]+)/u;

export function isSubstantive(text) {
  const reply = String(text || "").toLowerCase().replace(/’/g, "'").replace(CLOSINGS, " · ");
  if (CORRECTION.test(reply)) return true;
  const words = reply.replace(/[^\p{L}0-9'\s-]/gu, " ").split(/[\s-]+/).filter(Boolean);
  if (words.filter((w) => !ACK_WORDS.has(w)).length >= 2) return true;
  const corrected = reply.match(NEGATED_VALUE)?.[1];
  return corrected !== undefined && !ACK_WORDS.has(corrected);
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
    forget() {
      agentRun = userSinceGoodbye = "";
      goodbyeAt = null;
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
