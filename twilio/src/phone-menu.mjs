const DIGITS = { zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", star: "*", pound: "#", hash: "#" };
const KEY = `([0-9*#]|${Object.keys(DIGITS).join("|")})`;
const LABEL = "([a-z0-9]+(?:\\s+[a-z0-9]+)*)";
const LABEL_FIRST = new RegExp(`^for\\s+${LABEL}\\s*,?\\s+press\\s+${KEY}$`, "i");
const KEY_FIRST = new RegExp(`^press\\s+${KEY}\\s+(?:for|to)\\s+${LABEL}$`, "i");
const SELECTION_CUE = /^(?:please\s+)?(?:(?:make|enter)\s+your\s+selection|select\s+an\s+option)(?:\s+now)?$/i;
const EXTENSION_NOTICE = /^if you know your party['’]s extension,? you may dial it at any time$/i;
const TRANSFER_NOTICE = /(?:^|[.!?]\s*)(?:let me transfer you|please hold while i transfer (?:you|your call)|i['’]m transferring you now)[.!?]/gi;
const NEUTRAL_INTRO = /^(?:thank you for calling [a-z0-9 ]+|we appreciate your patience|our team is currently assisting other customers,? but your call is important to us|please listen closely as our menu options have changed)$/i;
const KEYPAD_INSTRUCTION = /\b(?:press|dial|enter|select|choose|keypad|extension)\b/i;
const RESTRICTION = /\b(?:not|never|only|unless|except|otherwise|cannot|need to|must|if|eligible|eligibility)\b|\b(?:don['’]t|can['’]t)\b/i;
// Published automated DTMF echo line. Ordinary destinations keep AI disclosure.
export const KEYPAD_TEST_NUMBER = "+15403053020";
const ECHO_LINE_END = /(?:^|[.!?]\s*)press the (?:hash|pound) key to end the call[.!?]?$/i;

export function phoneKeypadRoute(job) {
  const { phone_menu_option: option, phone_keypad_prompt: prompt, phone_keypad_digit: digit } = job.scenario_details ?? {};
  return option === undefined && prompt === undefined && digit === undefined ? null : { option, prompt, digit };
}

export function validPhoneMenuOption(value) {
  return typeof value === "string" && /^[a-z0-9]+(?: [a-z0-9]+)*$/i.test(value) && value.length <= 80;
}

export function validKeypadPrompt(prompt, digit) {
  return validPhoneMenuOption(prompt) && /^press any key\b/i.test(prompt) && !RESTRICTION.test(prompt) &&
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

function menuChoice(clause) {
  const labelFirst = clause.match(LABEL_FIRST);
  const keyFirst = clause.match(KEY_FIRST);
  if (labelFirst) return { label: labelFirst[1], key: labelFirst[2] };
  if (keyFirst) return { label: keyFirst[2], key: keyFirst[1] };
  return null;
}

function normalizeLabel(label) {
  return label.toLowerCase().replace(/\s+/g, " ").replace(/^(?:a|an|the) /, "");
}

// Wait for an explicit selection cue or a repeat of the approved choice.
// Neither a pause in audio nor a gap between transcript chunks ends a menu.
export function findMenuDigit(text, option) {
  if (!validPhoneMenuOption(option)) return null;
  // A returning greeting can follow the last spoken key without punctuation.
  const announcement = text.split(TRANSFER_NOTICE).at(-1).trim()
    .replace(/(\bpress\s+[a-z0-9*#]+)\s+(?=thank you for calling\b)/gi, "$1. ");
  if (!/[.!?]$/.test(announcement)) return null;
  const approved = normalizeLabel(option);
  const digits = new Set();
  const preamble = new Set();
  let announced = 0;
  let ready = false;
  for (const [, fragment] of announcement.matchAll(/([^.!?]+)[.!?]/g)) {
    const sentence = fragment.trim();
    if (EXTENSION_NOTICE.test(sentence)) continue;
    if (RESTRICTION.test(sentence)) return null;
    if (SELECTION_CUE.test(sentence)) {
      if (announced) ready = true;
      continue;
    }
    const choices = sentence.split(/,?\s+or\s+(?=(?:press|for)\s)/i).map(menuChoice);
    if (choices.some((choice) => !choice)) {
      // A repeating preamble is expected on menu loops. New unparsed language
      // after a match may qualify or retract the choice.
      if (KEYPAD_INSTRUCTION.test(sentence)) return null;
      const line = normalizeLabel(sentence);
      if (announced && !preamble.has(line)) return null;
      if (!announced && NEUTRAL_INTRO.test(line)) preamble.add(line);
      continue;
    }
    const matching = choices.filter(({ label }) => normalizeLabel(label) === approved);
    if (!matching.length) continue;
    announced++;
    for (const { key } of matching) digits.add(DIGITS[key.toLowerCase()] ?? key);
  }
  return (ready || announced > 1) && digits.size === 1 ? digits.values().next().value : null;
}
