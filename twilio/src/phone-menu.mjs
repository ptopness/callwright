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
  return mode ?? "inquiry";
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
