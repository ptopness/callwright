const RESTRICTION = /\b(?:not|never|only|unless|except|otherwise|cannot|need to|must|if|eligible|eligibility)\b|\b(?:don['’]t|can['’]t)\b/i;
// Published automated DTMF echo line. Ordinary destinations keep AI disclosure.
export const KEYPAD_TEST_NUMBER = "+15403053020";
const ECHO_LINE_END = /(?:^|[.!?]\s*)press the (?:hash|pound) key to end the call[.!?]?$/i;

export function phoneKeypadRoute(job) {
  const { phone_menu_option: option, phone_keypad_prompt: prompt, phone_keypad_digit: digit } = job.scenario_details ?? {};
  return option === undefined && prompt === undefined && digit === undefined ? null : { option, prompt, digit };
}

// Callers have one mode, auto, and one option, recordings_only. The others are test tools or
// older names. navigate is the engine behind recordings_only, and inquiry the one that stays
// silent until it can say "Sorry, wrong number".
export function phoneMenuMode(job) {
  const { phone_menu_mode: mode, phone_menu_exit: exit, recordings_only: recordingsOnly } = job.scenario_details ?? {};
  if (recordingsOnly === true) return "navigate";
  if (mode === undefined || mode === "auto" || mode === "inquiry") return exit === "wrong_number" ? "inquiry" : "auto";
  return mode;
}

export function outboundMenuMode(job) {
  const mode = phoneMenuMode(job);
  return mode === "off" || phoneKeypadRoute(job)?.prompt ? null : mode;
}

// Legacy, explicitly pinned inspections only. Never classify autonomous routes here.
const DIGIT_WORDS = [
  "zero one two three four five six seven eight nine",
  "cero uno dos tres cuatro cinco seis siete ocho nueve",
  "null eins zwei drei vier fünf sechs sieben acht neun",
  "zéro un deux trois quatre cinq six sept huit neuf",
  "zero uno due tre quattro cinque sei sette otto nove",
].map(line => line.split(" "));
const KEY_CUE = /\b(?:press|dial|push|pulse|presione|marque|oprima|drücken sie|wählen sie|tapez|appuyez sur|composez|faites(?=\s+le\s)|premere|prema|premi|digiti|digitare)\s+(?:(?:the|el|die|le|la|il)\s+)?(?:(?:number|key|número|taste|numéro|touche|tasto|numero)\s+)?(?!un\s+(?!(?:pour|afin|et|ou|puis)(?!\p{L}))\p{L})([\p{L}\d]+)(?![\p{L}\d])/giu;
// "Un" is the French one, but an article after a Spanish or Italian verb.
const FRENCH_CUE = /^(?:tapez|appuyez|composez|faites)\b/i;

export function announcedKeys(text) {
  const keys = [];
  for (const [cue, token] of text.matchAll(KEY_CUE)) {
    if (/^un$/i.test(token) && !FRENCH_CUE.test(cue)) continue;
    if (/^\d$/.test(token)) keys.push(token);
    else {
      const digit = DIGIT_WORDS.map(words => words.indexOf(token.toLowerCase())).find(i => i >= 0);
      if (digit !== undefined) keys.push(String(digit));
    }
  }
  return keys;
}

// The quote includes its own key instruction. "For service, press" ahead of
// "four" does not. Wording this cannot recognize counts as missing, so it waits.
// A number elsewhere in the quote, such as "Terminal 2", is not a key.
const ANY_KEY_WORD = /^(?:any|cualquier|jede|beliebige|toute|qualsiasi)$/i;
export function quotesKey(text, start, end) {
  let named = false;
  for (const cue of text.matchAll(KEY_CUE)) {
    const from = cue.index;
    const to = from + cue[0].length;
    if (from < end && to > end) return false;
    if (from >= start && to <= end && (announcedKeys(cue[0]).length || ANY_KEY_WORD.test(cue[1]))) named = true;
  }
  return named;
}

export function inspectionPin(job) {
  const { phone_menu_key: key, phone_menu_prompt: prompt } = job.scenario_details ?? {};
  return key === undefined && prompt === undefined ? null : { key, prompt };
}

// Compare the full approved option, tolerating transcription punctuation
// and "press two" vs "press 2". Do not match a prefix of a longer key.
export function pinText(text) {
  return text.toLowerCase().replace(KEY_CUE, match => {
    const [key] = announcedKeys(match);
    return key === undefined ? match : "press " + key;
  }).replace(/[^\p{L}\d*#]+/gu, " ").trim();
}

export function matchesInspectionPin(text, pin) {
  const expected = pinText(pin.prompt);
  const current = pinText(text);
  if (!(" " + current).endsWith(" " + expected)) return false;
  // Reject a conflicting assignment of the same digit, including an
  // emergency branch. Repeated announcements of the same option are fine.
  const parts = current.split(expected);
  return parts.every(part => {
    if (announcedKeys(part).includes(pin.key)) return false;
    // Require the complete final option from the previous key boundary.
    // A suffix alone could drop a prohibition or eligibility requirement.
    return !part.split(/\bpress \d\b/).at(-1).trim();
  });
}

const UNSAFE_ROUTE = /\b(?:emergenc(?:y|ies)|911|dispatch|on[- ]call|pay|payments?|purchase|authorize|confirm|consent|accept|agree|pin|password|passcode|verification code|account number|emergencias?|pago|pagar|notruf|zahlung)\b/i;
const MULTIPLE_KEYS = /\b(?:or|and|then|o|luego|oder|dann)\s+(?:\d|zero|one|two|three|four|five|six|seven|eight|nine|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve)\b|\d\s*[\d#*]/i;

// The words above don't cover French or Italian, and an inspection sends its key without a
// second check. Only automatic routing takes those languages.
const UNCHECKED_CUE = /\b(?:tapez|appuyez|composez|faites|premere|prema|premi|digiti|digitare)\b/i;

// Validate the complete prompt supplied in an explicit inspection brief.
export function validInspectionRoute(quote, key) {
  if (UNCHECKED_CUE.test(quote)) return false;
  // Nor French and Italian numbers after an instruction in another language.
  for (const [, token] of quote.matchAll(KEY_CUE)) {
    if (!/^\d$/.test(token) && !DIGIT_WORDS.slice(0, 3).some(words => words.includes(token.toLowerCase()))) return false;
  }
  const keys = announcedKeys(quote);
  if (keys.length !== 1 || keys[0] !== key) return false;
  if (/\p{Nd}\s*[\p{Nd}*#]/u.test(quote)) return null;
  if (UNSAFE_ROUTE.test(quote) || MULTIPLE_KEYS.test(quote) || /\b(?:not|never|don['’]t|no pulse|no presione|nicht)\b/i.test(quote)) return null;
  const route = quote.toLowerCase().replace(KEY_CUE, " ")
    .replace(/\b(?:please|for|to|the|press|para|el|la|für|bitte)\b/gu, " ")
    .replace(/[^\p{L}\d]+/gu, " ").trim();
  return /\p{L}/u.test(route);
}

export function menuText(text) {
  return text.toLowerCase().replace(/[^\p{L}\p{M}\p{Nd}*#]+/gu, " ").trim();
}

// Meaning and spoken numbers require an independent semantic check.
// A conflicting printed numeral still vetoes agreement between models.
export function groundedOption(transcript, quote, occurrence = transcript.indexOf(quote)) {
  if (!quote || !/\p{L}/u.test(quote) || occurrence < 0 || !transcript.startsWith(quote, occurrence)) return false;
  const before = transcript.slice(0, occurrence);
  const after = transcript.slice(occurrence + quote.length);
  if (/[\p{L}\p{Nd}]$/u.test(before) || /^[\p{L}\p{Nd}*#]/u.test(after)) return false;
  if (/\p{Nd}$/u.test(quote) && /^\s*[\p{Nd}*#]/u.test(after)) return false;
  return true;
}

export function consistentMapping(quote, destination, key) {
  // Remove only a unique, independently quoted destination. Never carve
  // digits out of a longer number or hide a second occurrence of the key.
  const index = quote.indexOf(destination);
  let mapping = quote;
  if (index >= 0 && index === quote.lastIndexOf(destination)) {
    const left = quote.slice(0, index);
    const right = quote.slice(index + destination.length);
    if ((/\p{Nd}$/u.test(left) && /^\p{Nd}/u.test(destination)) ||
        (/\p{Nd}$/u.test(destination) && /^\p{Nd}/u.test(right))) return false;
    mapping = left + " " + right;
  }
  return consistentPrintedKey(mapping, key);
}

// Auto dispatch cannot use a selector-supplied label to discard any numbers.
export function consistentPrintedKey(mapping, key) {
  // Unicode decimal digit sets are consecutive runs of zero through nine.
  const numeric = mapping.normalize("NFKC").replace(/\p{Nd}/gu, digit => {
    const code = digit.codePointAt(0);
    let start = code;
    while (/\p{Nd}/u.test(String.fromCodePoint(start - 1))) start--;
    return String((code - start) % 10);
  });
  const numbers = numeric.match(/\d+/g) ?? [];
  return !numbers.length || (numbers.length === 1 && numbers[0] === key);
}

export function canPressEarly(transcript, quote, occurrence = transcript.indexOf(quote)) {
  if (!groundedOption(transcript, quote, occurrence)) return false;
  const after = transcript.slice(occurrence + quote.length);
  return /[.!?。！？]$/u.test(quote) || /^\s*[.!?。！？]/u.test(after);
}

// A complete opening sentence must already have returned in the snapshot.
// Keep every byte of the option intact and reject any unknown continuation.
export function repeatedPass(snapshot) {
  const text = snapshot.trimStart();
  const first = text.match(/^.+?[.!?。！？]/su)?.[0];
  if (!first || first.length < 8) return;
  const next = text.indexOf(first, first.length);
  if (next < 0) return;
  const pass = text.slice(0, next);
  if ((pass.match(/[.!?。！？]/gu) ?? []).length < 3 || !continuesPass(pass, snapshot)) return;
  return pass;
}

export function continuesPass(pass, text) {
  const current = text.trimStart();
  return pass.repeat(Math.ceil(current.length / pass.length)).startsWith(current);
}

// Scheduling hint only. A repeated phrase cannot authorize a keypress.
export function hasReturningPhrase(text, previousMenu = "") {
  const seen = new Set();
  const previous = menuText(previousMenu);
  for (const part of text.split(/[.!?。！？\n]/u).slice(0, -1)) {
    const phrase = part.trim().toLowerCase().replace(/\s+/gu, " ");
    if (phrase.length < 8 || (previous && previous.includes(menuText(phrase)))) continue;
    if (seen.has(phrase)) return true;
    seen.add(phrase);
  }
  return false;
}

// A one-time greeting can precede the repeating portion of a recording.
// Match only ordered replays with two distinct phrases. This is never an
// authorization to press a key: the choice and verifier still need exact quotes.
function sentenceReplay(text) {
  const normalized = menuText(text);
  const seen = new Set();
  for (const sentence of text.split(/[.!?。！？\n]/u).slice(0, -1)) {
    const anchor = menuText(sentence);
    if (anchor.length < 8 || seen.has(anchor)) continue;
    seen.add(anchor);
    const first = normalized.indexOf(anchor);
    const next = normalized.indexOf(anchor, first + anchor.length);
    if (next < 0) continue;
    const cycle = normalized.slice(first, next);
    if (cycle.trim().length <= anchor.length || !cycle.endsWith(" ")) continue;
    const body = normalized.slice(first);
    if (!continuesPass(cycle, body)) continue;
    return { cycle, first, complete: body.length >= 2 * cycle.length - 1 };
  }
}

// The same strict replay, anchored on five words so it does not depend on
// sentence breaks in the transcript. Every later word must still match the first pass.
function wordReplay(text) {
  const normalized = menuText(text);
  const words = normalized.split(" ");
  let first = 0;
  for (let i = 0; i + 5 <= words.length; i++) {
    const anchor = words.slice(i, i + 5).join(" ") + " ";
    const next = normalized.indexOf(" " + anchor, first + anchor.length - 1) + 1;
    if (next) {
      const cycle = normalized.slice(first, next);
      if (cycle.length > anchor.length && continuesPass(cycle, normalized.slice(first))) {
        return { cycle, first, complete: normalized.length - first >= 2 * cycle.length - 1 };
      }
    }
    first += words[i].length + 1;
  }
}

// Distinct choices a menu offers. "Any other key" is a choice without a digit,
// and "press or say one" offers the same key as "press one".
const OR_SAY = /\b(press|dial|push|pulse|presione|marque|oprima|drücken sie|wählen sie)\s+(?:or|o|oder)\s+(?:say|diga|sagen sie)\b/giu;
function offeredChoices(spoken) {
  const text = spoken.replace(OR_SAY, "$1");
  const choices = new Set(announcedKeys(text));
  for (const [, token] of text.matchAll(KEY_CUE)) if (ANY_KEY_WORD.test(token)) choices.add("any");
  return choices;
}

// A repeating part with at most one option, after a different option was heard,
// is one option read twice. The rest of the menu may still be to come. Several
// repeating options can follow a one-time choice, such as a language.
function skipsOption(text, { cycle, first }) {
  const choices = offeredChoices(cycle);
  return choices.size < 2 && [...offeredChoices(menuText(text).slice(0, first))].some(choice => !choices.has(choice));
}

// One option read twice is not the menu starting over.
function repeatsWholeMenu(text, replay, quote) {
  const { cycle } = replay;
  if (skipsOption(text, replay)) return false;
  if (offeredChoices(cycle).size > 1) return true;
  const count = words => words.split(" ").filter(Boolean).length;
  // The wording is not recognized as several choices. Missing a loop only keeps
  // the call listening, so one long option must not pass for a whole menu.
  return count(cycle) >= 12 && count(cycle) - count(quote) >= 5;
}

// Repeated words alone could be a hold message. A looping menu must include
// words the selector recognized as this menu, or announce a key.
export function menuReplay(text, menuQuotes = []) {
  const recognized = cycle => {
    // A quote can span the point where the recording starts over.
    const heard = " " + cycle.repeat(2);
    return [...menuQuotes].map(menuText).filter(quote => quote && heard.includes(" " + quote + " "))
      .reduce((longest, quote) => quote.length > longest.length ? quote : longest, "");
  };
  const words = wordReplay(text);
  const quote = words && recognized(words.cycle);
  if (quote && repeatsWholeMenu(text, words, quote)) return words;
  const sentences = sentenceReplay(text);
  if (sentences && !skipsOption(text, sentences) && (recognized(sentences.cycle) || offeredChoices(sentences.cycle).size)) return sentences;
}

// The menu has started over, so every option in it has been heard. The replay
// must begin before the option, or cover the whole menu when that option is
// first. Options that share a prefix are not a restart.
export function menuRestarted(text, quote) {
  const replay = sentenceReplay(text) ?? wordReplay(text);
  if (!replay || skipsOption(text, replay)) return false;
  const repeated = menuText(text).slice(replay.first + replay.cycle.length).trim();
  const option = replay.cycle.indexOf(menuText(quote));
  return option === 0 ? repeated.length >= replay.cycle.trim().length : option > 0 && repeated.split(" ").length >= 5;
}

export function sameMenuReplay(snapshot, current) {
  if (!current.startsWith(snapshot)) return false;
  const replay = sentenceReplay(snapshot) ?? wordReplay(snapshot);
  return Boolean(replay && continuesPass(replay.cycle, menuText(current).slice(replay.first)));
}

// The model identifies a semantic cycle. Verify two distinct options in
// context, then check any audio transcribed since the model's snapshot.
export function confirmedCycle(snapshot, current, quote, evidence, key) {
  if (!quote || typeof evidence !== "string" || !evidence.trim() || evidence.length > 240 ||
      typeof key !== "string" || !/^[1-9]$/.test(key) || !current.startsWith(snapshot)) return false;
  const first = snapshot.indexOf(quote);
  const last = snapshot.lastIndexOf(evidence);
  if (first < 0 || last < first + quote.length ||
      !canPressEarly(snapshot, quote, first) || !canPressEarly(snapshot, evidence, last)) return false;
  const between = snapshot.slice(first + quote.length, last);
  if (!between.trim()) return false;
  if (current === snapshot) return true;
  // No unseen words may authorize a tone. Only the same continuation of
  // the previously heard cycle may arrive while the decision is pending.
  const continuation = menuText(current.slice(last + evidence.length));
  const known = menuText(between);
  if (known.startsWith(continuation)) return true;
  // An identical option can start again while the decision is in flight.
  // Permit the wrap only when the complete intervening text, the option
  // itself, and the following prefix have all been heard in this order.
  if (quote !== evidence) return false;
  const cycle = menuText(snapshot.slice(first + quote.length, last + evidence.length));
  return (cycle + " " + known).startsWith(continuation);
}

export function validPhoneMenuOption(value) {
  return typeof value === "string" && Boolean(value.trim()) && value.length <= 80;
}

export function validKeypadPrompt(prompt, digit) {
  return typeof prompt === "string" && prompt.length <= 80 && /^[a-z0-9]+(?: [a-z0-9]+)*$/i.test(prompt) && /^press any key\b/i.test(prompt) && !RESTRICTION.test(prompt) &&
    typeof digit === "string" && digit.length === 1 && /[0-9*#]/.test(digit);
}

export function findPromptDigit(text, prompt, digit, { waitForEchoLineEnd = false } = {}) {
  if (!validKeypadPrompt(prompt, digit) || RESTRICTION.test(text)) return null;
  if (waitForEchoLineEnd && !ECHO_LINE_END.test(text.trim())) return null;
  for (const [, sentence] of text.matchAll(/([^.!?]+)[.!?]/g)) {
    if (normalizeLabel(sentence.trim()) === normalizeLabel(prompt)) return digit;
  }
  return null;
}

export function queuedKeypadTones(events = []) {
  return events.filter(({ evt, queued }) => evt === "phone_menu.tone_queued" || (evt === "tool.press_digit" && queued === true)).length;
}

function normalizeLabel(label) {
  return label.toLowerCase().replace(/\s+/g, " ").replace(/^(?:a|an|the) /, "");
}

// An option is short. Anything longer may hold a transfer or a condition.
const OPTION_WORDS = 15;

function sentencesOf(text) {
  return text.split(/[.!?。！？]/u).filter(part => /[\p{L}\p{Nd}]/u.test(part));
}

function contains(text, part) {
  return (" " + text + " ").includes(" " + part + " ");
}

// Each option in a menu: where its key instruction is, and what was said since the option before it.
function menuOptions(text) {
  const cues = [...text.matchAll(KEY_CUE)].filter(cue => announcedKeys(cue[0]).length || ANY_KEY_WORD.test(cue[1]));
  let from = 0;
  return cues.map((cue, i) => {
    const to = cue.index + cue[0].length;
    const sentences = sentencesOf(text.slice(from, to));
    // "Press 4 for sales" names its key first. What it does follows, up to the end of the sentence.
    const keyFirst = menuText(cue[0]) === menuText(sentences.at(-1));
    const rest = keyFirst ? text.slice(to, cues[i + 1]?.index).match(/^[^.!?。！？]*/u)[0] : "";
    from = to + rest.length;
    return { at: cue.index, to, end: from, key: announcedKeys(cue[0])[0], sentences, keyFirst, rest };
  });
}

function optionText({ keyFirst, sentences, rest }) {
  return pinText(sentences.at(-1) + (keyFirst ? rest : ""));
}

// Whether an option says the same as the quoted one, "press 3" and "press three" alike.
// Undefined while the words after its key are still coming in.
function repeatsOption(text, option, quote) {
  const quoted = menuOptions(quote).find(({ key }) => key === option.key);
  if (!quoted) return false;
  const lead = pinText(quote.slice(0, quoted.at)), rest = pinText(quote.slice(quoted.to));
  const before = pinText(text.slice(0, option.at)), after = pinText(text.slice(option.to));
  if (lead && !(" " + before).endsWith(" " + lead)) return false;
  if (rest && !(after + " ").startsWith(rest + " ")) return rest.startsWith(after) ? undefined : false;
  // "Press 3" at the end may still become "press 30".
  return /\S/.test(text.slice(option.to)) || undefined;
}

// Whether words heard since the choice go back to an earlier menu.
export function returnsToMenu(previous, menu, added) {
  if (!previous?.trim()) return false;
  const heard = pinText(menu + added), before = pinText(menu);
  return [pinText(sentencesOf(previous)[0] ?? ""), ...menuOptions(previous).map(optionText)]
    .some(part => part.length >= 8 && contains(heard, part) && !contains(before, part));
}

// A person's greeting can begin like the recording. Nobody says this many of its words in a row.
const REPLAY_WORDS = 12;
// What may follow the chosen option before that, without a key of its own.
const END_WORDS = 6;

// Whether a sentence holds only options, or ends the option before it when it may (`ends`). What
// follows a key goes on in the same sentence: "Please hold" with a capital is a new one.
function onlyOptions(part, ends = false) {
  if (!menuText(part)) return true;
  const latest = menuOptions(part).at(-1);
  if (!latest && !ends) return false;
  const rest = latest ? part.slice(latest.to) : part, words = menuText(rest).split(" ").length;
  if (/^\P{L}*\p{Lu}/u.test(rest)) return false;
  return latest?.keyFirst ? words <= OPTION_WORDS && !rest.includes(",") : words <= END_WORDS;
}

// The menu's opening, before its first option, is playing again after the chosen option, so the
// choice will be offered again. `text` starts after the last key, so this holds even if an earlier
// menu begins with the same words. Repeated words elsewhere could be a condition ("only if you
// have a referral"), and anything new in between could be a transfer to a menu that begins alike.
export function playsAgain(text, quote) {
  const chosen = text.lastIndexOf(quote), first = menuOptions(text)[0];
  if (!quote || chosen < 0 || !first) return false;
  // The last sentence belongs to the first option, unless a transcript without periods has only one.
  const lead = sentencesOf(text.slice(0, first.at));
  const opening = first.keyFirst || lead.length < 2 ? lead : lead.slice(0, -1);
  const starts = opening.map((_, i) => menuText(opening.slice(i).join(" ")) + " ");
  const heard = text.slice(chosen + quote.length);
  return [...heard.matchAll(/(?<![\p{L}\p{Nd}])[\p{L}\p{Nd}]/gu)].some(({ index }) => {
    const again = menuText(heard.slice(index));
    if (again.split(" ").length < REPLAY_WORDS || !starts.some(start => start.startsWith(again + " "))) return false;
    // The end of the chosen option may come first ("or stay on the line"), and other options.
    const [end, ...between] = (/[.!?。！？]\s*$/u.test(quote) ? "." : "").concat(heard.slice(0, index)).split(/[.!?。！？]/u);
    return onlyOptions(end, true) && between.every(part => onlyOptions(part));
  });
}

// Whether new words name an option that the earlier menu didn't have. One in both could be either.
export function newToMenu(previous, menu, added) {
  if (!previous?.trim()) return true;
  const earlier = pinText(previous);
  return menuOptions(menu + added).some(option => option.to > menu.length && !contains(earlier, optionText(option)));
}

// What words heard since the choice say about it: true if the same menu is still playing,
// false if its key now does something else, undefined if they don't tell. Only complete options
// worded like the earlier ones or numbered next, or words the menu already said, show that it is
// still playing.
export function stillOffered(menu, quote, key, added) {
  if (!menuText(added)) return undefined;
  const text = menu + added;
  if (!groundedOption(text, quote) || !groundedOption(text, quote, menu.lastIndexOf(quote))) return false;
  const options = menuOptions(text);
  // An instruction may have begun before the choice and got its key since.
  const next = options.findIndex(option => option.to > menu.length);
  if (next < 0) return undefined;
  const known = options.slice(0, next), heard = options.slice(next);
  const repeats = heard.filter(option => option.key === key).map(option => repeatsOption(text, option, quote));
  if (repeats.includes(false)) return false;
  if (repeats.includes(undefined)) return undefined;
  const said = pinText(menu);
  // Words that only the chosen option has. A new option with all of them may correct it.
  const others = new Set(known.filter(option => option.key !== key).flatMap(option => optionText(option).split(" ")));
  const own = pinText(quote).split(" ").filter(word => word.length > 3 && !others.has(word));
  const corrects = part => {
    const words = pinText(part).split(" ");
    return own.length > 0 && own.every(word => words.includes(word));
  };
  const like = (part, starts) => {
    const words = menuText(part).split(" ");
    return contains(said, pinText(part)) || (words.length <= OPTION_WORDS && starts.has(words[0]) && !corrects(part));
  };
  // Menus count up and often end with zero, so an option with the next number or zero belongs to
  // this one however it is worded. It must be a sentence of its own: "press one, unless you are a
  // dealer, then press two" is a condition.
  const all = [...known, ...heard];
  const countsUp = i => {
    const option = heard[i], previous = all[known.length + i - 1];
    return previous && !option.rest.includes(",") && (option.key === "0" || Number(option.key) === Number(previous.key) + 1) &&
      /^\s*(?:[.!?。！？]|\p{Lu})/u.test(text.slice(previous.end)) && !corrects(optionText(option));
  };
  const starts = new Set(known.map(({ sentences }) => menuText(sentences.at(-1)).split(" ")[0]));
  const restStarts = new Set(known.filter(option => option.keyFirst).map(({ rest }) => menuText(rest).split(" ")[0]));
  const restLike = ({ rest }) => !rest.includes(",") && like(rest, restStarts);
  const latest = known.at(-1);
  if (latest?.keyFirst && menuText(text.slice(menu.length, latest.end)) && (latest.key === key || !restLike(latest))) return undefined;
  for (const [i, { sentences, keyFirst, ...option }] of heard.entries()) {
    if (!(like(sentences.at(-1), starts) || countsUp(i)) || !sentences.slice(0, -1).every(part => contains(said, pinText(part)))) return undefined;
    // The last one must have ended.
    if (keyFirst && !((restLike(option) || countsUp(i)) && (i < heard.length - 1 || option.end < text.length))) return undefined;
  }
  // Nothing may follow the latest option. Even the menu's own first words could be a person.
  return !menuText(text.slice(heard.at(-1).end)) || undefined;
}
