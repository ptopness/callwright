// Recording only. Notes when a silent call could have stopped because of what
// it heard, so the rules can be judged against what the call did next. Nothing
// here can press a key, hang up, change an answer or delay a decision.
export const SILENCE_MS = 30000;
export const WAITING_MS = 120000;
// Quiet ringing and hold music fall below the speech threshold.
export const SOUND_RMS = 60;
// Shorter runs than this are shared by the options of an ordinary menu.
const REPEAT_WORDS = 12;
const FEED_GAP_MS = 2000;

const words = text => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

// How much of `next` was already said in `prior`. Runs of four words tolerate
// the small transcription differences between two passes of one recording.
function shared(prior, next) {
  const runs = list => list.slice(3).map((_, i) => list.slice(i, i + 4).join(" "));
  const known = new Set(runs(prior)), found = runs(next);
  return found.filter(run => known.has(run)).length / found.length;
}

// `started` once a passage recurs, `complete` once the second pass has covered
// everything between the two copies. An introduction played once is ignored,
// and a shared greeting before different options is not a repeat.
export function repeatedPassage(text) {
  const list = words(text), seen = new Map();
  for (let i = 0; i + REPEAT_WORDS <= list.length; i++) {
    const key = list.slice(i, i + REPEAT_WORDS).join(" ");
    const first = seen.get(key);
    if (first === undefined) seen.set(key, i);
    else if (i - first >= REPEAT_WORDS) {
      const end = 2 * i - first;
      if (shared(list.slice(first, i), list.slice(i, end)) >= 0.7) return { started: true, complete: list.length >= end };
    }
  }
  return { started: false, complete: false };
}

export function createStopRules(connectedAt) {
  const hits = [], log = [];
  let frame, watchedFrom, readThrough = 0, sound = connectedAt, progress = connectedAt;
  let text = "", fresh = [], answered = false, waiting = false;
  let repeated = false, silent = false, stalled = false;

  function hit(rule, would, at) {
    hits.push({ rule, would, at, logged: log.length });
  }
  function heard(at) {
    sound = Math.max(sound, at);
    silent = false;
  }
  function advance(at) {
    progress = Math.max(progress, at);
    stalled = false;
  }

  return {
    // Every incoming frame, so a missing audio feed is not taken for silence.
    frame(at, audible) {
      // Silence counts only while the feed is being watched.
      if (frame === undefined || at - frame >= FEED_GAP_MS) watchedFrom = at;
      frame = at;
      if (audible) heard(at);
    },
    hear(delta, at, id) {
      heard(at);
      log.push({ what: "words", at });
      fresh.push({ id, text: delta });
      // Hold announcements are words, but not progress.
      if (!waiting) advance(at);
    },
    // `usable` is the controller's own judgment that it now holds an answer.
    // `through` is the last segment the decision saw.
    decided(d, at, { through, usable }) {
      answered = usable;
      readThrough = Math.max(readThrough, through);
      // A failed read says nothing about these words. Keep them for the repeat
      // rule and start the wait over, but do not let them block it for good.
      if (!d) return advance(at);
      waiting = d.scene === "hold" || d.scene === "transfer";
      // A repeated hold announcement belongs to the waiting rule.
      if (!waiting) {
        text += fresh.filter(s => s.id <= through).map(s => s.text).join("");
        advance(at);
      }
      fresh = fresh.filter(s => s.id > through);
      // Now, because this decision may press a key or end the call.
      if (repeated) return;
      const { started, complete } = repeatedPassage(text);
      if (started && (answered || complete)) {
        repeated = true;
        hit("repeat", answered ? "accept_answer" : "choose_once_or_hang_up", at);
      }
    },
    // Each menu level is compared only with itself.
    pressed(at) {
      log.push({ what: "key", at });
      text = "";
      fresh = [];
      answered = repeated = waiting = false;
      advance(at);
    },
    tick(at) {
      const watched = frame !== undefined && at - frame < FEED_GAP_MS;
      if (watched && !silent && at - Math.max(sound, watchedFrom) >= SILENCE_MS) {
        silent = true;
        hit("silence", "hang_up", at);
      }
      // Something was still playing. A dead line is the silence rule's. Words
      // not yet read could be a new menu.
      if (!stalled && !fresh.some(s => s.id > readThrough) && at - progress >= WAITING_MS && at - sound < SILENCE_MS) {
        stalled = true;
        hit("waiting", "hang_up", at);
      }
    },
    // `answerAt` is when the last words supporting the reported answer came.
    // `ending` is one read after the call, with the time of its last words.
    finish(at, { answerAt, ending } = {}) {
      const all = ending ? [...hits, { rule: "dead_end", would: ending.type === "closed" ? "report_closed" : "report_referred", at: ending.at }] : hits;
      const ms = t => Math.max(0, Math.round(t - connectedAt));
      return all.map(h => {
        // Order decides for live hits. A dead end is only known by its time.
        const after = what => log.some((e, i) => e.what === what && (h.logged === undefined ? e.at > h.at : i >= h.logged));
        const later = answerAt > h.at ? "answer" : after("key") ? "key" : after("words") ? "words" : "none";
        return { rule: h.rule, would: h.would, atMs: ms(h.at), later, endedMs: ms(at) };
      });
    },
  };
}
