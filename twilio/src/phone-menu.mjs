const RESTRICTION = /\b(?:not|never|only|unless|except|otherwise|cannot|need to|must|if|eligible|eligibility)\b|\b(?:don['’]t|can['’]t)\b/i;
// Published automated DTMF echo line. Ordinary destinations keep AI disclosure.
export const KEYPAD_TEST_NUMBER = "+15403053020";
const ECHO_LINE_END = /(?:^|[.!?]\s*)press the (?:hash|pound) key to end the call[.!?]?$/i;

export function phoneKeypadRoute(job) {
  const { phone_menu_option: option, phone_keypad_prompt: prompt, phone_keypad_digit: digit } = job.scenario_details ?? {};
  return option === undefined && prompt === undefined && digit === undefined ? null : { option, prompt, digit };
}

export function outboundMenuMode(job) {
  const mode = job.scenario_details?.phone_menu_mode;
  if (mode === "off" || phoneKeypadRoute(job)?.prompt) return null;
  return mode ?? (job.scenario_details?.phone_menu_option ? "inquiry" : "auto");
}

// Additional vetoes for known keypad phrases and exact inspection pins.
const DIGIT_WORDS = [
  "zero one two three four five six seven eight nine",
  "cero uno dos tres cuatro cinco seis siete ocho nueve",
  "null eins zwei drei vier fünf sechs sieben acht neun",
].map(line => line.split(" "));
const KEY_CUE = /\b(?:press|dial|push|pulse|presione|marque|oprima|drücken sie|wählen sie)\s+(?:(?:the|el|die)\s+)?(?:(?:number|key|número|taste)\s+)?([\p{L}\d]+)(?![\p{L}\d])/giu;

export function announcedKeys(text) {
  const keys = [];
  for (const [, token] of text.matchAll(KEY_CUE)) {
    if (/^\d$/.test(token)) keys.push(token);
    else {
      const digit = DIGIT_WORDS.map(words => words.indexOf(token.toLowerCase())).find(i => i >= 0);
      if (digit !== undefined) keys.push(String(digit));
    }
  }
  return keys;
}

export function inspectionPin(job) {
  const { phone_menu_key: key, phone_menu_prompt: prompt } = job.scenario_details ?? {};
  return key === undefined && prompt === undefined ? null : { key, prompt };
}

// Compare the full approved option, tolerating transcription punctuation
// and "press two" vs "press 2". Do not match a prefix of a longer key.
export function menuText(text) {
  return text.toLowerCase().replace(KEY_CUE, match => {
    const [key] = announcedKeys(match);
    return key === undefined ? match : "press " + key;
  }).replace(/[^\p{L}\d*#]+/gu, " ").trim();
}

export function matchesInspectionPin(text, pin) {
  const expected = menuText(pin.prompt);
  const current = menuText(text);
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

// Require a destination as well as a key. Check the surrounding announcement
// too: a selected substring can omit a condition or truncate a longer number.
export function automaticRouteId(transcript, quote, key, { verifiedRoute = false, occurrence } = {}) {
  const keys = announcedKeys(quote);
  if (!keys.length && verifiedRoute) {
    // The independent check cannot override a conflicting numeric mapping.
    // Unicode decimal digit sets are consecutive runs of zero through nine.
    const numeric = quote.normalize("NFKC").replace(/\p{Nd}/gu, digit => {
      const code = digit.codePointAt(0);
      let start = code;
      while (/\p{Nd}/u.test(String.fromCodePoint(start - 1))) start--;
      return String((code - start) % 10);
    });
    const numbers = numeric.match(/\d+/g) ?? [];
    if (numbers.length && (numbers.length !== 1 || numbers[0] !== key)) return null;
  } else if (keys.length !== 1 || keys[0] !== key) return null;
  const start = occurrence ?? transcript.indexOf(quote);
  if (start < 0 || !transcript.startsWith(quote, start)) return null;
  if (occurrence === undefined && start !== transcript.lastIndexOf(quote)) return null;
  let before = transcript.slice(0, start).split(/[.!?;。！？\n]/).at(-1);
  let after = /[.!?;。！？]\s*$/.test(quote) ? "" : transcript.slice(start + quote.length).split(/[.!?;。！？\n]/)[0];
  if (/[\p{L}\p{Nd}]$/u.test(before) || /^[\p{L}\p{Nd}*#]/u.test(after)) return null;
  // A comma may separate the option from its key, or two different
  // options. Trim only neighbors with their own explicit keypad cue.
  if (/,\s*$/.test(before) && announcedKeys(before).length) before = "";
  if (/^\s*,/.test(after) && announcedKeys(after).length) after = "";
  const context = before + quote + after;
  if (/\p{Nd}\s*[\p{Nd}*#]/u.test(context)) return null;
  if (UNSAFE_ROUTE.test(context) || MULTIPLE_KEYS.test(context) || /\b(?:not|never|don['’]t|no pulse|no presione|nicht)\b/i.test(context)) return null;
  const route = quote.toLowerCase().replace(KEY_CUE, " ")
    .replace(/\b(?:please|for|to|the|press|para|el|la|für|bitte)\b/gu, " ")
    .replace(/[^\p{L}\d]+/gu, " ").trim();
  return /\p{L}/u.test(route) ? key + ":" + route : null;
}

// A partial transcript can end halfway through a key or before a condition.
// Require a finished option and check the entire surrounding sentence.
export function canPressEarly(transcript, quote, key, occurrence) {
  if (!automaticRouteId(transcript, quote, key, { occurrence })) return false;
  const start = occurrence ?? transcript.indexOf(quote);
  const before = transcript.slice(0, start).split(/[.!?。！？]/u).at(-1);
  const after = transcript.slice(start + quote.length);
  if (!/[.!?。！？]$/u.test(quote) && !/^\s*[.!?。！？]/u.test(after)) return false;
  return !RESTRICTION.test(before + quote);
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

function replayText(text) {
  return text.toLowerCase().replace(/[.,!?;:。！？\s]+/gu, " ").trim();
}

// The model identifies a semantic cycle. Verify two distinct options in
// context, then check any audio transcribed since the model's snapshot.
export function confirmedCycle(snapshot, current, quote, evidence, key) {
  if (!quote || typeof evidence !== "string" || !evidence.trim() || evidence.length > 240 ||
      typeof key !== "string" || !/^[1-9]$/.test(key) || !current.startsWith(snapshot)) return false;
  const first = snapshot.indexOf(quote);
  const last = snapshot.lastIndexOf(evidence);
  if (first < 0 || last < first + quote.length ||
      !canPressEarly(snapshot, quote, key, first) || !canPressEarly(snapshot, evidence, key, last)) return false;
  const between = snapshot.slice(first + quote.length, last);
  if (!announcedKeys(between).some(other => other !== key)) return false;
  // Don't mistake a conflicting assignment for an intervening option.
  // Normalize spoken digits before checking both destination wordings.
  const normalized = " " + menuText(snapshot) + " ";
  for (const option of new Set([menuText(quote), menuText(evidence)])) {
    for (const other of new Set(announcedKeys(snapshot))) {
      if (other !== key && normalized.includes(" " + option.replace(/\bpress \d\b/, "press " + other) + " ")) return false;
    }
  }
  if (current === snapshot) return true;
  // No unseen words may authorize a tone. Only the same continuation of
  // the previously heard cycle may arrive while the decision is pending.
  const continuation = replayText(current.slice(last + evidence.length));
  const known = replayText(between);
  if (known.startsWith(continuation)) return true;
  // An identical option can start again while the decision is in flight.
  // Permit the wrap only when the complete intervening text, the option
  // itself, and the following prefix have all been heard in this order.
  if (quote !== evidence) return false;
  const cycle = replayText(snapshot.slice(first + quote.length, last + evidence.length));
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
