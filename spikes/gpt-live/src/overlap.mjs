// Talk-over metric: how often the agent started speaking before the other side finished a
// sentence. Pure; computed from the transcript at the end of each call.
//
// GPT-Live's transcript splices the agent's fragments into the middle of the other side's
// sentence when it talks over them:
//   user "…how can I"  /  agent "Hi,"  /  user " help"  /  agent " I'm"  /  user " you"
// A talk-over is an agent entry between two user entries where the first doesn't end a
// sentence and the second continues it (starts lower-case). A chain like the one above counts
// once. Conservative: a cut-off that the other side then rephrases isn't counted.
const ENDS_SENTENCE = /[.?!…]["')\]]?\s*$/;
const CONTINUES = /^\s*[\p{Ll}\d]/u;

export function countTalkOver(transcript = []) {
  const t = transcript.filter((e) => e && typeof e.text === "string" && e.text.trim());
  const examples = [];
  let count = 0;
  let chained = false;
  for (let i = 1; i + 1 < t.length; i++) {
    const before = t[i - 1], agent = t[i], after = t[i + 1];
    const hit = agent.role === "assistant" && before.role === "user" && after.role === "user"
      && !ENDS_SENTENCE.test(before.text) && CONTINUES.test(after.text);
    if (hit) {
      if (!chained) {
        count += 1;
        if (examples.length < 5) examples.push(`${tail(before.text)} | ${agent.text.trim()} | ${after.text.trim()}`);
      }
      chained = true;
      i += 1;          // the next user entry may itself be cut off: keep the chain
    } else if (t[i].role === "user" || t[i].role === "assistant") {
      chained = false;
    }
  }
  return { count, agentTurns: t.filter((e) => e.role === "assistant").length, examples };
}

function tail(text) {
  const words = text.trim().split(/\s+/);
  return (words.length > 4 ? "…" : "") + words.slice(-4).join(" ");
}
