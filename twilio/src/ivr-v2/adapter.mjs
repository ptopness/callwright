import { navigation } from "./controller.mjs";
import { createStopRules } from "./stop-rules.mjs";

const OVERLAP_MS = 2000;

// Silent listening for a recorded answer. The inspection wrapper owns muting,
// transport identity, request accounting and provider lifecycle.
// With `onAnswered`, a confirmed person is handed over instead of ending the
// call, and `voicemail` reports a confirmed voicemail while listening goes on.
// `recordedAnswers: false` means no recording can finish it.
export function createSilentNavigation({
  call, objective, isActive, ask, keypad, onDecision, timeout, requestLimit, actionLimit, clock = Date.now, readEnding, overlapReads = true,
  onAnswered, recordedAnswers = true, mode = "navigate", hangups = {
    complete: "hangup.menu_navigation_complete", stopped: "hangup.menu_inspection_stopped", timeout: "hangup.menu_inspection_timeout",
  },
}) {
  const pickup = Boolean(onAnswered);
  const state = navigation(objective, { requestLimit, actionLimit,
    // Saved response tapes turn both off, to keep their original read order.
    overlapMs: overlapReads ? OVERLAP_MS : undefined, confirmStop: overlapReads, reread: overlapReads, pickup });
  const live = new AbortController();
  const heard = [];
  let rules;
  // Recording must never affect the call, so a fault here only stops recording.
  let recording = Boolean(readEnding);
  function observe(record) {
    if (!recording || !Number.isFinite(call.connectedAt)) return;
    try {
      return record(rules ??= createStopRules(call.connectedAt));
    } catch {
      recording = false;
    }
  }
  const running = new Map();
  // When each check started and how much it had heard, as a length and never the words.
  const snapshots = new Map();
  let readyAt, pressing, finished;
  let whitespace = "";
  let handedOver = false;

  // The menu is over. Returns the hang-up reason, unless a person was confirmed.
  function stopped() {
    if (!pickup || state.ended !== "person" || !state.answered) return hangups.stopped;
    if (!handedOver) {
      handedOver = true;
      live.abort();
      onAnswered();
    }
    return null;
  }

  function transcript(delta, now) {
    // The provider sets ending before the stream delivers its last deltas.
    // Preserve corrections for the read-only assessment until disconnect.
    if (finished || (!state.ended && !isActive())) return;
    // GPT-Live can tokenize a separator as its own delta.
    if (!delta.trim()) { whitespace += delta; return; }
    state.hear(whitespace + delta, now);
    if (recording) {
      const text = whitespace + delta;
      heard.push({ id: heard.length + 1, at: now, text });
      observe(r => r.hear(text, now, heard.length));
    }
    whitespace = "";
    if (!state.ended) readyAt ??= now + 500;
  }

  async function evaluate(q, { send, read } = {}) {
    const final = q.phase === "final" || q.phase === "reread";
    const started = clock();
    const source = q.phase === "reread" ? "navigation_v2_reread" : final ? "navigation_v2_final" :
      q.phase === "confirm" ? "navigation_v2_confirm" : "navigation_v2";
    const snapshot = { ...(Number.isFinite(call.connectedAt) && { atMs: q.at - call.connectedAt }),
      heardChars: q.segments.reduce((sum, { text }) => sum + text.length, 0) };
    snapshots.set(q.id, snapshot);
    const meta = { request: q.id, mode, source, ...snapshot };
    onDecision("phone_menu.decision_requested", meta);
    let d;
    try {
      d = await ask({ mode: "navigate", silentNavigation: pickup ? { ...q, pickup, recordedAnswers } : q, signal: final ? undefined : AbortSignal.any([live.signal, read.signal]) });
    } catch {
      if (!final && live.signal.aborted && !read.signal.aborted) return;
      if (final || state.awaiting(q.id)) onDecision("phone_menu.decision_failed", meta);
    }
    const elapsedMs = clock() - started;
    const now = q.at + elapsedMs;
    // A newer read or a keypress already settled these words, even if that
    // read also ended the navigation. A disconnect or timeout stays silent.
    if (read?.signal.aborted) {
      onDecision("phone_menu.decision_result", { ...meta, action: "wait", reason: "superseded", elapsedMs });
      return;
    }
    if (!final && (state.ended || !isActive() || now - call.connectedAt >= timeout)) return;
    if (d?.progress === "complete" && !recordedAnswers) d = { ...d, progress: "missing", answer: "", evidence: 0 };
    const intent = state.resolve(q.id, d, now);
    for (const [id, other] of running) if (id !== q.id && !state.awaiting(id)) other.read.abort();
    if (!final) observe(r => r.decided(d, now, { through: q.segments.length,
      usable: state.holdsAnswer }));
    let reason = state.decisionResult;
    // Private call record only. Operational events are logged and can be
    // forwarded to clients. Never include the route or menu text there.
    let proposalLog;
    if (q.phase === "live" && d?.action === "press") {
      const prior = q.tones.at(-1);
      proposalLog = {
        request: q.id, digit: d.key, route: d.route, scene: d.scene, access: d.access, progress: d.progress,
        transition: d.transition, expectedTransition: prior ? "new" : "initial", sentThrough: prior?.sentThrough ?? 0,
        rawOffer: d.proposalEvidence?.rawOffer ?? d.offer, offer: d.offer,
        segments: d.proposalEvidence?.segments ?? q.segments.map(({id,text}) => ({id,text})),
        failures: state.decisionFailures ?? [reason], reason, elapsedMs,
      };
      (call.navigationProposals ??= []).push(proposalLog);
    }
    if (intent) {
      // Use the original socket capability. Never retry an ambiguous write.
      pressing = q.id;
      reason = await send(intent.key, () => onDecision("phone_menu.key_requested"));
      if (proposalLog) proposalLog.reason = reason;
      if (reason === "queued") observe(r => r.pressed(clock()));
      if (reason !== "queued") {
        state.end("transport");
        onDecision("phone_menu.tone_failed", { reason });
      }
    }
    if (reason === "stop" && state.ended === "person" && !pickup) onDecision("phone_menu.human_answered");
    const proposal = typeof d?.key === "string" && (pickup ? /^[0-9]$/ : /^[1-9]$/).test(d.key) && d.action === "press"
      ? { digit: d.key } : undefined;
    onDecision("phone_menu.decision_result", {
      ...meta, reason, elapsedMs, ...(reason === "stop" && { scene: state.ended }), ...(["stop_unconfirmed", "voicemail_confirmed"].includes(reason) && { scene: d.scene }),
      action: proposal ? "press" : d?.progress === "complete" || reason === "reread_answered" || ["none","corrected"].includes(d?.change) ? "found" : "wait",
      ...(proposal && { proposal }),
    });
    if (reason === "stop" && pickup) stopped();
  }

  function tick(now, transport) {
    if (!isActive()) return null;
    if (state.commitGoal()) return hangups.complete;
    if (state.ended && state.ended !== "timeout") return stopped();
    if (now - call.connectedAt >= timeout) {
      state.end("timeout");
      live.abort();
      return hangups.timeout;
    }
    if (!state.ended) observe(r => r.tick(now));
    if (!transport || now < readyAt) return null;
    const q = state.request(now, { quiet: true, human: pickup && call.answeredBy === "human" });
    // Quiet, or a spent request budget, settled an earlier suspicion.
    if (state.ended) {
      if (state.ended === "person" && !pickup) onDecision("phone_menu.human_answered");
      onDecision("phone_menu.decision_result", { request: state.lastRequest, mode, source: "navigation_v2",
        ...snapshots.get(state.lastRequest),
        reason: "stop", scene: state.ended, elapsedMs: 0, action: "wait" });
      return stopped();
    }
    if (q) {
      readyAt = undefined;
      // Overlapping reads share one keypad window, so open it only to send.
      // Keep the socket and stream this read was listening to.
      const { socket, streamSid } = transport;
      const send = q.phase === "live" ? (...args) => keypad.open({ socket, streamSid })(...args) : undefined;
      const read = new AbortController();
      const entry = { read };
      running.set(q.id, entry);
      entry.done = evaluate(q, { send, read }).finally(() => running.delete(q.id));
    }
    return null;
  }

  // Asked beside the final read, so a failed call reports no later. Nothing it
  // returns reaches the answer. A closed office only labels a call without one.
  async function findEnding() {
    if (!heard.length) return;
    try {
      const d = await readEnding({ mode: "navigate", silentNavigation: { phase: "ending", goal: objective, segments: heard, tones: [] } });
      const last = heard.find(s => s.id === d?.evidence);
      if (last && ["closed", "referred"].includes(d.ending)) {
        return { type: d.ending, at: last.at, message: typeof d.message === "string" ? d.message.trim().slice(0, 300) : "" };
      }
    } catch { /* The rule is simply not recorded. */ }
  }

  async function reconcile() {
    const stoppedAt = clock();
    state.end("disconnect");
    live.abort();
    if (keypad.disconnect()) await running.get(pressing)?.done;
    const q = state.ended === "transport" || !recordedAnswers ? null : state.finalRequest(clock());
    // An answer already in hand needs no reason for the call to have failed.
    const unanswered = recordedAnswers ? q && !q.accepted : state.ended !== "transport";
    const [ending] = await Promise.all([recording && unanswered ? findEnding() : undefined, q && evaluate(q)]);
    const again = state.rereadRequest(clock());
    if (again) await evaluate(again);
    // A disconnected write may have no queued event. Compare every intent
    // with its own matched playback, independent of the final read.
    const { answer, verified, discarded, tones, decisions } = state.outcome();
    // Answer text stays in the private call record. Events carry only why.
    if (discarded.length) call.navigationDiscardedAnswers = discarded;
    for (const { answer: _, ...entry } of discarded) onDecision("phone_menu.answer_discarded", entry);
    observe(r => {
      const source = answer && decisions.findLast(e => e.held);
      const answerAt = source && heard[(source.evidence || source.through) - 1]?.at;
      for (const entry of r.finish(stoppedAt, { answerAt, ending })) onDecision("phone_menu.stop_rule", entry);
    });
    if (state.ended === "transport") return {};
    // A key pressed after the notice means the line went on.
    const closed = !answer && ending?.type === "closed" && !tones.some(tone => tone.sentAt > ending.at);
    return { answer, verified, source: "navigation_v2", ...(closed && { closed: ending.message }),
      recovered: Boolean(q) && ["answered","corrected","reread_answered"].includes(state.decisionResult),
      playbackConfirmed: tones.every(tone => tone.playedAt != null) };
  }

  return {
    audio: state.audio, frame(at, audible) { if (audible) state.sound(at); observe(r => r.frame(at, audible)); }, playback: state.mark, transcript, tick,
    finish: () => finished ??= reconcile(),
    get voicemail() { return state.voicemail; },
  };
}
