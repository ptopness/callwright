// Language-neutral talk-over measurement from audio timing, not transcript text.
// Runs alongside overlap.mjs (the text count) so the two can be compared. Pure apart from
// Date.now() defaults; the provider feeds it audio chunks. Measurement only.
//
// Caller side: Twilio streams the caller's audio in real time (20 ms mu-law chunks), so a
// chunk's arrival time is when it was said. Agent side: GPT-Live sends audio in bursts faster
// than real time and Twilio plays it in order, so we model Twilio's playback queue: a chunk
// starts playing when the previous one finishes (or now, if the queue is empty).
//
// A talk-over = the agent starts speaking while the caller is mid-speech. A barge-in = the
// caller starts while the agent is speaking (often the caller interrupting, or line echo).
import { mulawRms } from "./audio.mjs";

const BYTES_PER_MS = 8;   // 8 kHz mu-law
const WINDOW_MS = 5000;
const MAX_WINDOWS = 120; // ten minutes

export function createSegmentTrack({ gapMs = 250 } = {}) {
  const segments = [];
  let cur = null;
  return {
    add(startMs, durMs, loud) {
      if (!loud || durMs <= 0) return;
      const end = startMs + durMs;
      if (cur && startMs - cur.end <= gapMs) cur.end = Math.max(cur.end, end);
      else { cur = { start: startMs, end }; segments.push(cur); }
    },
    segments,
  };
}

export function createAudioTalkOver({ startMs, agentRms = 300, callerRms = 500, gapMs = 250, timeline = false } = {}) {
  const agent = createSegmentTrack({ gapMs });
  const caller = createSegmentTrack({ gapMs });
  const callerLevels = [];
  // Five-second windows on the same local clock as transcript arrivals.
  const windows = timeline ? [] : null;
  function windowAt(at) {
    if (!windows) return;
    const index = Math.floor(Math.max(0, at - startMs) / WINDOW_MS);
    if (index >= MAX_WINDOWS) return;
    while (windows.length <= index) {
      windows.push({ startMs: windows.length * WINDOW_MS, receivedMs: 0, nearSilentMs: 0, loudMs: 0, transcriptDeltas: 0 });
    }
    return windows[index];
  }
  let playEnd = 0;   // when the agent audio already queued at Twilio finishes playing
  return {
    transcriptDelta(now) {
      const w = windowAt(now);
      if (w) w.transcriptDeltas++;
    },
    agentChunk(base64, now = Date.now()) {
      const bytes = Buffer.byteLength(String(base64 || ""), "base64");
      if (!bytes) return;
      const dur = bytes / BYTES_PER_MS;
      const start = Math.max(now, playEnd);
      playEnd = start + dur;
      agent.add(start - startMs, dur, mulawRms(base64) >= agentRms);
    },
    callerChunk(base64, now = Date.now()) {
      const bytes = Buffer.byteLength(String(base64 || ""), "base64");
      if (!bytes) return;
      const dur = bytes / BYTES_PER_MS;
      const rms = mulawRms(base64);
      // Attribute each inbound packet to its estimated start (normally 20 ms).
      const w = windowAt(now - dur);
      if (w) {
        w.receivedMs += dur;
        if (rms <= 8) w.nearSilentMs += dur;
        if (rms >= callerRms) w.loudMs += dur;
      }
      if (callerLevels.length < 30000) callerLevels.push(rms);   // ~10 min of 20 ms chunks
      caller.add(now - dur - startMs, dur, rms >= callerRms);
      return rms >= callerRms ? dur : 0;
    },
    result(endMs) {
      if (windows && endMs > startMs) windowAt(Math.min(endMs, startMs + MAX_WINDOWS * WINDOW_MS) - 1);
      return { ...computeOverlaps(agent.segments, caller.segments), callerRmsThreshold: callerRms,
        callerLevels: levels(callerLevels), ...(windows && { callerTimeline: windows.map(w => ({ ...w })) }) };
    },
  };
}

// minOverlapMs filters out a few ms of edge noise: real talk-over is audible overlap.
// newTurnGapMs: only a segment that STARTS A TURN counts (that side was quiet this long first).
// On the owner's inbound test the agent paused 0.3 s inside "…How can I help?", the caller began,
// and the agent finished "help?" over them: that's the caller barging in, not the agent jumping in.
export function computeOverlaps(agentSegs, callerSegs, { minOverlapMs = 150, maxEvents = 10, newTurnGapMs = 600 } = {}) {
  const overlap = (a, b) => Math.min(a.end, b.end) - Math.max(a.start, b.start);
  const startsTurn = (segs, i) => i === 0 || segs[i].start - segs[i - 1].end >= newTurnGapMs;
  const talkOvers = [];
  const bargeIns = [];
  agentSegs.forEach((a, i) => {
    if (!startsTurn(agentSegs, i)) return;
    const c = callerSegs.find((c) => c.start < a.start && c.end > a.start);
    if (c && overlap(a, c) >= minOverlapMs) talkOvers.push({ atMs: Math.round(a.start), overlapMs: Math.round(overlap(a, c)) });
  });
  callerSegs.forEach((c, i) => {
    if (!startsTurn(callerSegs, i)) return;
    const a = agentSegs.find((a) => a.start < c.start && a.end > c.start);
    if (a && overlap(a, c) >= minOverlapMs) bargeIns.push({ atMs: Math.round(c.start), overlapMs: Math.round(overlap(a, c)) });
  });
  const sum = (xs) => xs.reduce((s, x) => s + x.overlapMs, 0);
  return {
    talkOvers: talkOvers.length,
    talkOverMs: sum(talkOvers),
    bargeIns: bargeIns.length,
    bargeInMs: sum(bargeIns),
    agentSegments: agentSegs.length,
    callerSegments: callerSegs.length,
    events: talkOvers.slice(0, maxEvents),
  };
}

// Caller loudness spread, to tune the caller threshold against real lines.
function levels(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const p = (q) => Math.round(s[Math.min(s.length - 1, Math.floor(q * s.length))]);
  return { p10: p(0.1), p50: p(0.5), p90: p(0.9), max: Math.round(s[s.length - 1]) };
}
