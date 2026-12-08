const DIGITS = { zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", star: "*", pound: "#", hash: "#" };
const KEY = `([0-9*#]|${Object.keys(DIGITS).join("|")})`;
const LABEL = "([a-z0-9]+(?:\\s+[a-z0-9]+)*)";
const LABEL_FIRST = new RegExp(`^for\\s+${LABEL}\\s*,?\\s+press\\s+${KEY}$`, "i");
const KEY_FIRST = new RegExp(`^press\\s+${KEY}\\s+(?:for|to)\\s+${LABEL}$`, "i");

export function phoneMenuOption(job) {
  return job.scenario_details?.phone_menu_option;
}

export function validPhoneMenuOption(value) {
  return typeof value === "string" && /^[a-z0-9]+(?: [a-z0-9]+)*$/i.test(value) && value.length <= 80;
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

// Only complete sentences are eligible. Every alternative in the same
// sentence must itself announce a complete option, or we skip the sentence.
export function findMenuDigit(text, option) {
  if (!validPhoneMenuOption(option)) return null;
  const approved = normalizeLabel(option);
  const digits = new Set();
  for (const [, sentence] of text.matchAll(/([^.!?]+)[.!?]/g)) {
    const choices = sentence.trim().split(/,?\s+or\s+(?=(?:press|for)\s)/i).map(menuChoice);
    if (choices.some((choice) => !choice)) continue;
    for (const { label, key } of choices) {
      if (normalizeLabel(label) === approved) digits.add(DIGITS[key.toLowerCase()] ?? key);
    }
  }
  return digits.size === 1 ? digits.values().next().value : null;
}
