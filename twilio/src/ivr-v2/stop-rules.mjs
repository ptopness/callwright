// Recording only. Notes when a silent call could have stopped because of what
// it heard, so the rules can be judged against what the call did next. Nothing
// here can press a key, hang up, change an answer or delay a decision.
export const SILENCE_MS = 30000;
export const WAITING_MS = 120000;
// This many words in the same order mean the recording has come round again.
// Shorter runs are shared by the options of an ordinary menu.
const REPEAT_WORDS = 12;

const words = text => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

// `started` once a passage recurs, `complete` once the second pass has covered
// everything between the two copies. An introduction played once is ignored.
export function repeatedPassage(text) {
  const list = words(text), seen = new Map();
  for (let i = 0; i + REPEAT_WORDS <= list.length; i++) {
    const key = list.slice(i, i + REPEAT_WORDS).join(" ");
    const first = seen.get(key);
    if (first === undefined) seen.set(key, i);
    else if (i - first >= REPEAT_WORDS) return { started: true, complete: list.length >= 2 * i - first };
  }
  return { started: false, complete: false };
}

export function createStopRules(connectedAt) {
  const hits = [];
  let sound = connectedAt, progress = connectedAt;
  let text = "", checked = 0, answered = false, waiting = false;
  let repeated = false, silent = false, stalled = false;

  function hit(rule, would, at) {
    hits.push({ rule, would, atMs: Math.max(0, Math.round(at - connectedAt)), later: "none" });
  }
  // The strongest thing that happened after a rule would have applied.
  function later(what) {
    const rank = ["none", "words", "key", "answer"];
    for (const h of hits) if (rank.indexOf(what) > rank.indexOf(h.later)) h.later = what;
  }
  function advance(at) {
    progress = Math.max(progress, at);
    stalled = false;
  }

  return {
    audio(at) {
      sound = Math.max(sound, at);
      silent = false;
    },
    hear(delta, at) {
      this.audio(at);
      later("words");
      text += delta;
      // Hold announcements are words, but not progress.
      if (!waiting) advance(at);
    },
    decided(d, at) {
      if (!d) return;
      waiting = d.scene === "hold" || d.scene === "transfer";
      if (!waiting) advance(at);
      if (d.progress === "complete" && d.answer?.trim()) answered = true;
    },
    // Each menu level is compared only with itself.
    pressed(at) {
      later("key");
      text = "";
      checked = 0;
      answered = repeated = waiting = false;
      advance(at);
    },
    tick(at) {
      if (!repeated && text.length !== checked) {
        checked = text.length;
        const { started, complete } = repeatedPassage(text);
        if (started && (answered || complete)) {
          repeated = true;
          hit("repeat", answered ? "accept_answer" : "choose_once_or_hang_up", at);
        }
      }
      if (!silent && at - sound >= SILENCE_MS) {
        silent = true;
        hit("silence", "hang_up", at);
      }
      if (!stalled && at - progress >= WAITING_MS) {
        stalled = true;
        hit("waiting", "hang_up", at);
      }
    },
    // `ending` is one read after the call: closed, referred or none, with the
    // time of the last words supporting it.
    finish(at, { answer, ending } = {}) {
      if (answer) later("answer");
      if (ending) {
        hit("dead_end", ending.type === "closed" ? "report_closed" : "report_referred", ending.at);
        if (answer) hits.at(-1).later = "answer";
        else if (ending.more) hits.at(-1).later = "words";
      }
      const endedMs = Math.max(0, Math.round(at - connectedAt));
      return hits.map(h => ({ ...h, endedMs }));
    },
  };
}
