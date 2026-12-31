import { menuText } from "./phone-menu.mjs";

const READ_EVERY_MS = 3000;
const QUIET_MS = 1200;
const MAX_READS = 100;
const MIN_NEW_CHARS = 40;
// What a machine is playing when the answer counts. A person's answer belongs to the conversation.
const RECORDED = new Set(["recording", "menu", "replay", "hold", "transfer"]);

// Notices when a recording has given everything an automatic call asked for. It only reads.
// Keys, speech and people stay with the menu checks and the voice.
// Two reads in a row must agree, the second after more words or a pause.
export function createRecordedAnswer({ goal, ask, onDecision = () => {}, limit = MAX_READS }) {
  const segments = [], tones = [];
  let reads = 0, readAt = 0, through = 0, heardAt = 0, soundAt = 0, pending = false, epoch = 0;
  let first, result;
  let looped = false, loopRead = false; // A recording that starts over has finished. Read it once more then.

  // Hold messages repeat for hours. Words heard before cannot add an answer.
  function newWords() {
    const fresh = menuText(segments.slice(through).map(s => s.text).join(""));
    if (!fresh) return 0;
    const before = " " + menuText(segments.slice(0, through).map(s => s.text).join("")) + " ";
    if (!before.includes(" " + fresh + " ")) return fresh.length;
    if (fresh.length >= MIN_NEW_CHARS) {
      through = segments.length;
      looped = !loopRead;
    }
    return 0;
  }

  async function read(now) {
    pending = true;
    reads++;
    readAt = now;
    const heard = segments.length, started = epoch;
    through = heard;
    let d;
    try {
      d = await ask({ mode: "navigate", silentNavigation: { phase: "confirm", goal, segments: [...segments], tones: [...tones] } });
    } catch { /* The next words are read again. */ }
    pending = false;
    if (started !== epoch) return;
    const complete = d?.progress === "complete" && typeof d.answer === "string" && d.answer.trim() &&
      Number.isInteger(d.evidence) && d.evidence > 0 && d.evidence <= heard && RECORDED.has(d.scene);
    const agreed = complete && first;
    onDecision("phone_menu.answer_read", { request: reads, elapsedMs: Date.now() - now,
      reason: !d ? "error" : agreed ? "complete" : complete ? "provisional" : "open" });
    if (agreed) result = d.answer.trim();
    else first = complete ? { heard } : undefined;
  }

  return {
    hear(text, now) {
      if (!text) return;
      segments.push({ id: segments.length + 1, at: now, text });
      if (text.trim()) heardAt = now;
    },
    sound(now) { soundAt = now; },
    key(key, now) {
      tones.push({ id: tones.length + 1, key, route: "", selectedThrough: segments.length, sentThrough: segments.length, sentAt: now });
    },
    // A person or a conversation took over. What they say is not a recording.
    reset() {
      epoch++;
      first = undefined;
    },
    // `recorded`: a menu, a hold or another recording is likely playing.
    tick(now, recorded) {
      if (result || pending || !recorded || reads >= limit || !segments.length) return;
      const quiet = now - Math.max(heardAt, soundAt) >= QUIET_MS;
      if (first) {
        if (segments.length > first.heard || quiet) return void read(now);
        return;
      }
      if (now - readAt < READ_EVERY_MS && !quiet) return;
      const fresh = newWords();
      if (fresh >= MIN_NEW_CHARS || (quiet && fresh)) {
        loopRead = false;
        void read(now);
      } else if (looped) {
        looped = false;
        loopRead = true;
        void read(now);
      }
    },
    get answer() { return result; },
  };
}
