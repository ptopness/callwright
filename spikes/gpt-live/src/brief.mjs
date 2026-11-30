// Per-call brief for GPT-Live, built from Callwright's existing brain.
// Reuses dispatch-core.composeCall() (grounding -> {{variables}}) and the same
// generic-prompt.md the Retell agent uses, so the spike tests the platform,
// not a forked prompt.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

// dispatch-core resolves its data files (schema, profiles, phrases) relative to
// the process cwd, so load it with cwd temporarily set to the repo root.
function withRepoCwd(fn) {
  const prev = process.cwd();
  process.chdir(REPO_ROOT);
  try { return fn(); } finally { process.chdir(prev); }
}

const core = withRepoCwd(() => require(path.join(REPO_ROOT, "dispatch-core.js")));

// The prompt file carries Retell-specific header/footer comment lines that start
// with a single "# " (section headings use "##"). Drop them; keep everything else.
export function loadPromptTemplate(lang = "en") {
  const L = String(lang || "en").toLowerCase().split("-")[0];
  const file = L === "en" ? "generic-prompt.md" : `generic-prompt.${L}.md`;
  let text;
  try {
    text = readFileSync(path.join(REPO_ROOT, file), "utf8");
  } catch {
    text = readFileSync(path.join(REPO_ROOT, "generic-prompt.md"), "utf8");
  }
  return text
    .split(/\r?\n/)
    .filter((line) => !/^#( |$)/.test(line) && !/^# -+$/.test(line))
    .join("\n")
    .trim();
}

// {{var}} substitution, same syntax Retell uses. Missing vars render as "".
export function fillTemplate(tpl, vars) {
  return tpl.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => (vars[k] != null ? String(vars[k]) : ""));
}

// Spike-only disclosure experiment (maintainer, 2026-11-29): keep the ask
// first, shorten the disclosure to "I'm an AI assistant.", and make sure it is
// still heard if the callee talks over the opener. Rewrites only the text sent
// to GPT-Live; generic-prompt.md (shared with production Retell) is untouched.
// Set SPIKE_DISCLOSURE=original to send the prompt's wording unchanged.
export const SHORT_DISCLOSURE = "I'm an AI assistant.";
const LONG_DISCLOSURE = /(?:—\s*and|and)\s+just\s+so\s+you\s+know,\s+I'm\s+an\s+AI\s+assistant\s+calling\s+on\s+someone's\s+behalf\.?/gi;
const DISCLOSURE_RECOVERY = `
## If you're interrupted before the AI disclosure
If the other person starts talking before you've said "${SHORT_DISCLOSURE}", don't force it in.
Follow the conversation, and slip it in at the next natural moment, as a brief aside where it fits
(for example while confirming a detail: "Got it, December 6th. I'm an AI assistant, by the way.").
Do it early in the call, before you wrap up, and only once; never repeat it.`;

export function applyDisclosure(text, mode = process.env.SPIKE_DISCLOSURE || "short") {
  if (mode === "original") return text;
  return text.replace(LONG_DISCLOSURE, SHORT_DISCLOSURE) + "\n" + DISCLOSURE_RECOVERY;
}

// Tool-name adaptation: the prompt says "end-call function" in places; GPT-Live
// sees our tool as end_call. Add a short platform note rather than editing the
// shared prompt.
const PLATFORM_NOTE = `
## Before you say goodbye: is the objective fully answered?
Your objective is: {{objective}}{{must_confirm_line}}
Before wrapping up, check that EVERY part of it{{must_confirm_also}} is answered. A partial answer is not done: for
example, if you need their hours and they only said when they close, ask "And what time do you
open?" Ask at most one short follow-up per missing part, then wrap up. If they can't or won't
answer, accept that politely and end the call.

## Tools on this call
- To press a keypad digit for a phone menu, call the press_digit tool with the digit.
- To hang up, call the end_call tool (this is the "end-call function" referred to above).`;

// The goodbye check must cover must_confirm too: the analysis grades against it, and an
// objective like "do they have a Peloton?" can be answered while the hours are still open.
export function platformNoteVars(vars) {
  const raw = vars.must_confirm;
  const mc = (Array.isArray(raw) ? raw.join(", ") : String(raw ?? "")).trim();
  return {
    ...vars,
    must_confirm_line: mc ? `\nYou must also confirm: ${mc}` : "",
    must_confirm_also: mc ? " (and every must-confirm item)" : "",
  };
}

// Dry-run read-back: Callwright's own buildReadback, adjusted for what this
// provider actually does (no retries, short disclosure, no keypad tones).
export function readback(job, { lang = "en", testTo = null, mode = process.env.SPIKE_DISCLOSURE || "short" } = {}) {
  return withRepoCwd(() => {
    const composed = core.composeCall(JSON.parse(JSON.stringify(job)), { lang });
    const lines = core.buildReadback(job, composed, { testTo, agentId: "GPT-Live (instructions sent per call)" });
    const short = mode !== "original";
    return lines
      .map((l) => {
        if (l.startsWith("Retry:")) return "Retry:       none (this provider doesn't redial; place the call again if needed)";
        // The shared phrase file previews the long disclosure; show what this agent actually says.
        if (short && l.startsWith("Opens with:")) return `Opens with:  "Hi there! ${composed.vars.opening_ask} ${SHORT_DISCLOSURE}"`;
        return l;
      })
      .concat([
        short
          ? `Disclosure:  "${SHORT_DISCLOSURE}" right after the ask; enforced if someone talks over it`
          : "Disclosure:  original prompt wording; enforced if someone talks over it",
        "Limits:      can't press keypad digits (phone menus); one call at a time",
      ]);
  });
}

export function validate(job) {
  return withRepoCwd(() => core.validateJob(job));
}

export function buildBrief(job, { lang = "en" } = {}) {
  return withRepoCwd(() => {
    const validation = core.validateJob(job);
    if (validation && validation.ok === false) {
      const err = new Error(`Invalid job: ${JSON.stringify(validation.errors)}`);
      err.code = "INVALID_JOB";
      throw err;
    }
    const composed = core.composeCall(job, { lang });
    const instructions = applyDisclosure(fillTemplate(loadPromptTemplate(lang), composed.vars)) + "\n" + fillTemplate(PLATFORM_NOTE, platformNoteVars(composed.vars));
    const unfilled = instructions.match(/\{\{\s*\w+\s*\}\}/g) || [];
    return {
      instructions,
      vars: composed.vars,
      lang: composed.lang,
      missingRecommended: composed.missingRecommended,
      unfilled,
    };
  });
}
