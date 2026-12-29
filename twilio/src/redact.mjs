// Hide sensitive numbers the owner says in call notes, before they are saved
// or shown. Numbers that the other person gives stay, unless they are repeating
// one of the owner's hidden numbers.
//
// The default for a number of four or more digits from the owner is to hide it.
// It stays only when the conversation or its form shows that it is a price,
// date, time, phone number, ZIP code, street address or reference number.
export const HIDDEN = "[number hidden]";

const UNITS = { zero: "0", o: "0", oh: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6",
  seven: "7", eight: "8", nine: "9", ten: "10", eleven: "11", twelve: "12", thirteen: "13", fourteen: "14",
  fifteen: "15", sixteen: "16", seventeen: "17", eighteen: "18", nineteen: "19" };
const TENS = { twenty: "2", thirty: "3", forty: "4", fifty: "5", sixty: "6", seventy: "7", eighty: "8", ninety: "9" };
const SCALE = { hundred: "00", thousand: "000", million: "000000" };
const FILLER = new Set(["uh", "um", "er", "hmm", "mm", "hm", "mhmm", "okay", "ok", "yes", "yeah", "yep", "so", "then", "and",
  "dash", "hyphen", "space", "dot", "period", "right", "alright", "sure", "it's", "that's", "is"]);
// Joins digits inside one spoken number. "and" and "is" would join two numbers.
const JOINER = new Set(["uh", "um", "er", "then", "dash", "hyphen", "space", "dot", "period"]);
const MONTHS = "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";
const NUMBER_WORD = "(?:" + [...Object.keys(UNITS), ...Object.keys(TENS), "hundred", "first", "second", "third", "fifth", "eighth",
  "ninth", "twelfth", "twentieth", "thirtieth", "[a-z]+(?:teen|four|six|seven|ten|elev|en)th"].join("|") + ")";

// Forms that show what a number is. Earlier entries win where two overlap.
const FORMS = [
  ["money", /\$\s?\d[\d,]*(?:\.\d+)?/g],
  ["time", /(?<![\d:])\d{1,2}:\d{2}(?::\d{2})?(?![\d:])/g],
  ["date", /(?<![\d/])\d{1,2}\/\d{1,2}(?:\/\d{2,4})?(?![\d/])/g],
  ["dashed", /(?<![\d-])(?:\d{1,2}-\d{1,2}-\d{2,4}|(?:19|20)\d\d-\d\d-\d\d)(?![\d-])/g],
  ["date", new RegExp(`\\b(?:${MONTHS})\\.?\\s+(?:\\d{1,2}(?:st|nd|rd|th)?\\b(?:,?\\s+(?:19|20)\\d\\d\\b)?(?!\\s*[\\d-])|(?:19|20)\\d\\d\\b(?!\\s*[\\d-])|${NUMBER_WORD}\\b(?:[\\s,-]+${NUMBER_WORD}\\b){0,5})`, "gi")],
  ["date", new RegExp(`\\b(?:\\d{1,2}(?:st|nd|rd|th)|(?:twenty |thirty )?${NUMBER_WORD}) (?:of )?(?:${MONTHS})\\b(?:,?\\s+(?:19|20)\\d\\d\\b)?`, "gi")],
  ["ordinal", /\b\d{1,3}(?:st|nd|rd|th)\b/gi],
  ["street", /(?<![\d-]\s*)\b\d{1,6}(?=\s+(?:[NSEW]\.?\s+|(?:North|South|East|West)\s+)?(?:\d+(?:st|nd|rd|th)|(?:[A-Z][a-z]+\s+){0,2}[A-Z][a-z]+)\s+(?:Street|St|Avenue|Ave|Road|Rd|Drive|Dr|Lane|Ln|Court|Ct|Boulevard|Blvd|Way|Place|Pl|Circle|Terrace|Highway|Parkway)\b)/gi],
  ["grouped", /(?<!\d[\s,.-]*)\d{1,3},\d{3}(?![\s,.-]*\d)/g],
];
const UNIT_AFTER = /^\s*(?:dollars?|bucks|cents?|percent|%|miles?|years?|months?|weeks?|days?|hours?|minutes?|people|guests|pounds|square|sq|feet|gallons?|grand|k\b|a\.?m\b|p\.?m\b|o'clock)/i;

const REFERENCE = "(?:confirmation|reference|order|invoice|case|claim|ticket|tracking|reservation|booking|quote)";
// What the words around a number say it is. The nearest one wins.
const TOPICS = new RegExp([
  `(?<reference>${REFERENCE} (?:number|code|id|#))`,
  "(?<birth>birth|\\bborn\\b|\\bdob\\b|\\bexp(?:iration|iry|\\.)? date)",
  "(?<zip>\\bzip\\b(?: ?code)?|postal code)",
  "(?<amount>security deposit|promo code|\\bprices?\\b|\\bcosts?\\b|\\bpay\\b|\\bpaid\\b|\\boffer|\\bworth\\b|mileage|\\bmiles\\b|\\bincome\\b|\\bsalary\\b|\\bdeposit\\b|down payment|\\bborrow|\\bfinanc|loan amount|\\bhow (?:much|many)\\b|\\bamount\\b|\\btotal\\b|\\bbudget\\b|\\brent\\b|\\bwhat year\\b|\\bmodel\\b|\\bappointment\\b|\\bwhat time\\b)",
  "(?<phone>\\bphone\\b|\\bcell\\b|\\bmobile\\b|\\bextension\\b|\\bcall ?back\\b|\\b(?:call|reach|text) (?:me|you|us|him|her|them)\\b|\\bfax\\b|area code|direct (?:line|number))",
  "(?<sensitive>\\baccount|\\bmember(?:ship)?\\b|\\bsocial\\b|\\bssn\\b|licen[sc]e|\\bcard\\b|\\bcv[vc]\\b|\\bsecurity\\b|\\bcode\\b|\\bpin\\b|pass ?(?:code|word|port)|\\brouting\\b|\\bpolicy number|\\bloan (?:number|id)|\\btax id|\\bein\\b|\\bvin\\b|\\bverif|\\bidentif|\\bid\\b|\\blast (?:four|4)\\b)",
].join("|"), "gi");

const digitsOf = (s) => s.replace(/\D/g, "");
const words = (s) => s.toLowerCase().match(/[a-z0-9']+/g) || [];
const isYear = (v) => /^(?:19|20)\d\d$/.test(v);

function topics(text) {
  return [...text.matchAll(TOPICS)].map(m => ({ at: m.index, kind: Object.keys(m.groups).find(k => m.groups[k]) }));
}

function numberToken(word, exact) {
  if (/^(?:[a-z]{0,4}\d[a-z\d]*)$/i.test(word) && !/^\d+(?:am|pm|k|st|nd|rd|th)$/i.test(word)) return { value: word.toUpperCase() };
  if (Object.hasOwn(UNITS, exact)) return { value: UNITS[exact], unit: UNITS[exact].length === 1 };
  if (Object.hasOwn(TENS, exact)) return { value: TENS[exact] + "0", tens: true };
  if (Object.hasOwn(SCALE, exact)) return { value: SCALE[exact], scale: true };
  return null;
}

// Find each number in one line: { start, end, form, value }.
function numbersIn(text) {
  const found = [];
  for (const [form, pattern] of FORMS) {
    for (const m of text.matchAll(pattern)) {
      const start = m.index, end = start + m[0].length;
      if (!found.some(f => start < f.end && end > f.start)) found.push({ start, end, form, value: dateValue(m[0]) });
    }
  }
  let run = null, repeat = 1, letters = [];
  const close = () => {
    if (run) {
      if (run.tail) run.end = run.tail;
      delete run.tail;
      if (UNIT_AFTER.test(text.slice(run.end)) && digitsOf(run.value).length <= 7) run.form = "unit";
      found.push(run);
    }
    run = null; repeat = 1; letters = [];
  };
  let last = 0;
  const tokens = [...text.matchAll(/[a-z0-9]+(?:'[a-z]+)?/gi)];
  for (let i = 0; i < tokens.length; i++) {
    const m = tokens[i], start = m.index, end = start + m[0].length, exact = m[0].toLowerCase();
    if (!/^[\s.,()#/:\u2010-\u2015-]*$/.test(text.slice(last, start)) || found.some(f => f !== run && start < f.end && end > f.start)) close();
    last = end;
    if (found.some(f => start < f.end && end > f.start)) continue;
    let number = numberToken(m[0], exact);
    // "Oh, 2 of us" is not a zero.
    if (!run && /^oh?$/.test(exact) && !/^ (?=\S)/.test(text.slice(end))) number = null;
    if (number) {
      if (!run) run = { start: letters[0]?.start ?? start, form: "digits", value: letters.map(l => l.value).join("") };
      else run.value += letters.map(l => l.value).join("");
      letters = [];
      if (number.unit && run.tens) run.value = run.value.slice(0, -1) + number.value;
      else run.value += number.value.repeat(repeat);
      run.tens = number.tens;
      if (number.scale) run.form = "grouped";
      run.end = end;
      repeat = 1;
    } else if (exact === "double" || exact === "triple") {
      if (!run) run = { start, end, form: "digits", value: "" };
      repeat = exact === "double" ? 2 : 3;
    } else if (/^[a-z]$/i.test(m[0]) && (run || !/^[ai]$/i.test(m[0]))) {
      const spelled = /^\s+(?:as in|for|like)\s+[a-z]+/i.exec(text.slice(end));
      const letter = { start, value: m[0].toUpperCase() };
      letters.push(letter);
      if (spelled) {
        last = end + spelled[0].length;
        while (tokens[i + 1] && tokens[i + 1].index < last) i++;
      }
      // A license number can end in letters. "A" is more often a word.
      if (run && !/^[ai]$/i.test(m[0])) run.tail = last;
    } else if (!(run && (JOINER.has(exact) || (exact === "and" && /^\s*then\b/i.test(text.slice(end)))))) {
      close();
    }
    if (number && run) delete run.tail;
  }
  close();
  return found.filter(f => /\d/.test(f.value)).sort((a, b) => a.start - b.start);
}

// Month names become numbers so that the same date matches in either form.
function dateValue(s) {
  const month = new RegExp(`\\b(${MONTHS})\\b`, "i").exec(s);
  const index = month && "janfebmaraprmayjunjulaugsepoctnovdec".indexOf(month[1].slice(0, 3).toLowerCase()) / 3 + 1;
  const parts = numericWords(month ? s.slice(month.index + month[0].length) : s);
  return (index ? [String(index), ...parts] : parts).map(p => p.replace(/^0+(?=\d)/, "")).join("");
}

function numericWords(s) {
  return s.match(/\d+/g) || words(s).flatMap(w => UNITS[w] || (TENS[w] ? TENS[w] + "0" : []));
}

function distance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

// Is `part` the same number as `whole`, a piece of it, or a slight mishearing?
function repeats(part, whole) {
  const plain = (v) => digitsOf(v).length >= 3 ? digitsOf(v) : v;
  const p = plain(part), w = plain(whole);
  if (p === w) return true;
  if (p.length >= 4 && w.includes(p)) return true;
  return Math.min(p.length, w.length) >= 6 && Math.abs(p.length - w.length) <= 1 &&
    distance(p, w) <= (Math.min(p.length, w.length) >= 9 ? 2 : 1);
}

const onlyFiller = (s) => words(s).every(w => FILLER.has(w));

// One spoken number can span several lines, with "okay" or a read-back between.
function group(entries) {
  const groups = [], open = new Map();
  entries.forEach((entry, index) => {
    const numbers = numbersIn(entry.text);
    let rest = entry.text;
    for (const n of [...numbers].reverse()) rest = rest.slice(0, n.start) + " " + rest.slice(n.end);
    const other = !entry.mine;
    // A real sentence from the other side ends the number being read.
    if (open.has(other) && !onlyFiller(rest) && (words(rest).length > 4 || entry.text.includes("?") || topics(rest).length)) open.delete(other);
    let current = open.get(entry.mine);
    open.delete(entry.mine);
    if (!numbers.length && onlyFiller(entry.text) && current) open.set(entry.mine, current);
    numbers.forEach((n, i) => {
      const head = i === 0 && onlyFiller(entry.text.slice(0, n.start));
      if (n.form === "digits" && head && current) {
        current.value += n.value;
        current.parts.push({ index, ...n });
      } else {
        current = { mine: entry.mine, at: entry.at, value: n.value, form: n.form, parts: [{ index, ...n }] };
        groups.push(current);
      }
      if (i === numbers.length - 1 && n.form === "digits" && onlyFiller(entry.text.slice(n.end))) open.set(entry.mine, current);
    });
  });
  return groups;
}

function topicOf(entries, { index, start, end }) {
  const own = topics(entries[index].text.slice(0, start)).at(-1);
  if (own) return own.kind;
  const after = topics(entries[index].text.slice(end, end + 40))[0]?.kind;
  if (after === "sensitive" || after === "birth") return after;
  for (let i = index - 1, seen = 0; i >= 0 && seen < 4; i--) {
    if (onlyFiller(entries[i].text)) continue;
    const kind = topics(entries[i].text).at(-1)?.kind;
    // An old question about a price must not expose a later code.
    if (kind) return seen < 2 || kind === "sensitive" || kind === "birth" ? kind : null;
    seen++;
  }
  return null;
}

function sensitive(entries, g) {
  const first = g.parts[0], topic = topicOf(entries, first), { form, value } = g;
  const digits = digitsOf(value).length;
  if (form === "money" || form === "time" || form === "street" || form === "unit") return false;
  const before = entries[first.index].text.slice(0, first.start);
  if (form === "date" && /\bexpir\w*\W+(?:is |on |in )?$/i.test(before) &&
    entries.slice(Math.max(0, first.index - 4), first.index + 1).some(e => /\bcard\b/i.test(e.text))) return true;
  if (form === "date" || form === "ordinal") return topic === "birth";
  // A real amount ends in zeros or is short. A code next to "hundred" is not one.
  if (form === "grouped" && value.replace(/0+$/, "").length > 6) return true;
  if (form === "dashed" || form === "grouped") return topic === "birth" || topic === "sensitive";
  if (topic === "birth") return digits >= 2;
  if (topic === "sensitive") return digits >= 3 || (digits >= 2 && value.length >= 4);
  if (digits < 4 && !(digits >= 2 && value.length >= 6)) return false;
  if (topic === "reference") return digits >= 13;
  if (topic === "amount" && digits <= 6) return false;
  if (topic === "phone" && /^(?:1?\d{10})$/.test(value)) return false;
  if (topic === "zip" && /^(?:\d{5}|\d{9})$/.test(value)) return false;
  if (g.parts.length === 1) {
    if (isYear(value)) return false;
    if (/^\d{5}$/.test(value) && (/\b[A-Z]{2},?\s+$/.test(before) || numbersIn(before).some(n => n.form === "street"))) return false;
    if (/\b(?:at|by|around|until|till|before|after)\s+$/i.test(before) && /^(?:1[0-2]|[1-9])[0-5]\d$/.test(value)) return false;
  }
  return true;
}

// While a call is live the owner may still be reading a number out. Hide its
// opening digits too, until later words show what it was.
function unfinished(entries, g) {
  if (!["digits", "grouped"].includes(g.form)) return false;
  const last = g.parts.at(-1);
  if (entries.findLastIndex(e => e.mine === g.mine) !== last.index || !onlyFiller(entries[last.index].text.slice(last.end))) return false;
  return !g.mine || !["amount", "zip", "reference"].includes(topicOf(entries, g.parts[0]));
}

// "447", "Okay, 447": the other side repeats a piece as the owner reads it out.
function readBack(entries, g, cuts) {
  const { index, start, end } = g.parts[0], text = entries[index].text;
  return g.form === "digits" && g.value.length >= 2 && Boolean(cuts[index - 1]?.length) && entries[index - 1].mine &&
    onlyFiller(text.slice(0, start) + " " + text.slice(end));
}

// entries: [{ mine, at, text }] in time order. Returns the text of each line.
export function redactOwnerNumbers(entries, { live = false } = {}) {
  const hidden = [], theirs = [], cuts = entries.map(() => []);
  // The phones can pick up each other's sound. When both sides have the same
  // number within a second, it is one voice, so treat it as the owner's.
  const order = (g) => g.at + (g.mine ? 0 : 1000);
  for (const g of group(entries).sort((a, b) => order(a) - order(b))) {
    const said = theirs.some(v => repeats(g.value, v));
    let hide;
    if (g.mine) {
      const secret = sensitive(entries, g);
      hide = !said && (secret || (live && unfinished(entries, g)));
      if (hide) hidden.push(g.value);
    } else {
      // An amount can share digits with a hidden number.
      hide = !said && !["money", "time", "unit", "street", "ordinal"].includes(g.form) && hidden.some(v => repeats(g.value, v) || (digitsOf(v).length >= 6 && digitsOf(g.value).includes(digitsOf(v))) ||
        (readBack(entries, g, cuts) && v.includes(g.value)) ||
        (live && unfinished(entries, g) && g.value.length >= 2 && v.includes(g.value)));
      if (!hide) theirs.push(g.value);
    }
    if (hide) for (const p of g.parts) cuts[p.index].push(p);
  }
  return entries.map(({ text }, i) => cuts[i].sort((a, b) => b.start - a.start)
    .reduce((out, { start, end }) => out.slice(0, start) + HIDDEN + out.slice(end), text));
}
