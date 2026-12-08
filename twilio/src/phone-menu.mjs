const DIGITS = { zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", star: "*", pound: "#", hash: "#" };
const KEY = `([0-9*#]|${Object.keys(DIGITS).join("|")})`;

export function phoneMenuOption(job) {
  return job.scenario_details?.phone_menu_option;
}

export function validPhoneMenuOption(value) {
  return typeof value === "string" && /^[a-z0-9]+(?: [a-z0-9]+)*$/i.test(value) && value.length <= 80;
}

// Match a complete option label, with an explicit command and a single digit.
export function findMenuDigit(text, option) {
  if (!validPhoneMenuOption(option)) return null;
  const label = option.replaceAll(" ", "\\s+");
  const start = "(?:^|[.!?;,]\\s*|\\bor\\s+)";
  const end = "(?=$|[.!?;]|,\\s*(?:or\\s+)?(?:for|press)\\b|\\s+(?:or\\s+)?(?:for|press)\\b)";
  const before = new RegExp(`${start}for\\s+${label}\\s*,?\\s+press\\s+${KEY}${end}`, "gi");
  const after = new RegExp(`${start}press\\s+${KEY}\\s+for\\s+${label}${end}`, "gi");
  const matches = [...text.trim().matchAll(before), ...text.trim().matchAll(after)];
  const digits = new Set(matches.map(([, key]) => DIGITS[key.toLowerCase()] ?? key));
  return digits.size === 1 ? digits.values().next().value : null;
}
