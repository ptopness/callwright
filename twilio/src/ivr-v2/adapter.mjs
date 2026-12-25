import { navigation } from "./controller.mjs";

// Only the silent, goal-only path enters here. The inspection wrapper owns
// muting, transport identity, request accounting and provider lifecycle.
export function createSilentNavigation({
  call, objective, isActive, ask, keypad, onDecision, timeout, requestLimit, actionLimit, clock = Date.now,
}) {
  const state = navigation(objective, { requestLimit, actionLimit });
  const live = new AbortController();
  let readyAt, pending, finished;
  let whitespace = "";

  function transcript(delta, now) {
    // The provider sets ending before the stream delivers its last deltas.
    // Preserve corrections for the read-only assessment until disconnect.
    if (finished || (!state.ended && !isActive())) return;
    // GPT-Live can tokenize a separator as its own delta.
    if (!delta.trim()) { whitespace += delta; return; }
    state.hear(whitespace + delta, now);
    whitespace = "";
    if (!state.ended) readyAt ??= now + 500;
  }

  async function evaluate(q, send) {
    const final = q.phase === "final";
    const started = clock();
    const source = final ? "navigation_v2_final" :
      q.phase === "confirm" ? "navigation_v2_confirm" : "navigation_v2";
    const meta = { request: q.id, mode: "navigate", source };
    onDecision("phone_menu.decision_requested", meta);
    let d;
    try {
      d = await ask({ mode: "navigate", silentNavigation: q, signal: final ? undefined : live.signal });
    } catch {
      if (!final && live.signal.aborted) return;
      onDecision("phone_menu.decision_failed", meta);
    }
    const elapsedMs = clock() - started;
    const now = q.at + elapsedMs;
    if (!final && (state.ended || !isActive() || now - call.connectedAt >= timeout)) return;
    const intent = state.resolve(q.id, d, now);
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
      reason = await send(intent.key, () => onDecision("phone_menu.key_requested"));
      if (proposalLog) proposalLog.reason = reason;
      if (reason !== "queued") {
        state.end("transport");
        onDecision("phone_menu.tone_failed", { reason });
      }
    }
    if (reason === "stop" && state.ended === "person") onDecision("phone_menu.human_answered");
    const proposal = typeof d?.key === "string" && /^[1-9]$/.test(d.key) && d.action === "press"
      ? { digit: d.key } : undefined;
    onDecision("phone_menu.decision_result", {
      ...meta, reason, elapsedMs, ...(reason === "stop" && { scene: state.ended }),
      action: proposal ? "press" : d?.progress === "complete" || ["none","corrected"].includes(d?.change) ? "found" : "wait",
      ...(proposal && { proposal }),
    });
  }

  function tick(now, transport) {
    if (!isActive()) return null;
    if (state.commitGoal()) return "hangup.menu_navigation_complete";
    if (state.ended && state.ended !== "timeout") return "hangup.menu_inspection_stopped";
    if (now - call.connectedAt >= timeout) {
      state.end("timeout");
      live.abort();
      return "hangup.menu_inspection_timeout";
    }
    if (pending || !transport || now < readyAt) return null;
    const q = state.request(now, { quiet: true });
    if (state.ended === "person") {
      onDecision("phone_menu.human_answered");
      return "hangup.menu_inspection_stopped";
    }
    if (q) {
      readyAt = undefined;
      const send = q.phase === "live" ? keypad.open(transport) : undefined;
      pending = evaluate(q, send).finally(() => { pending = undefined; });
    }
    return null;
  }

  async function reconcile() {
    state.end("disconnect");
    live.abort();
    if (keypad.disconnect()) await pending;
    const q = state.ended === "transport" ? null : state.finalRequest(clock());
    if (q) await evaluate(q);
    // A disconnected write may have no queued event. Compare every intent
    // with its own matched playback, independent of the final read.
    const { answer, verified, discarded, tones } = state.outcome();
    // Answer text stays in the private call record. Events carry only why.
    if (discarded.length) call.navigationDiscardedAnswers = discarded;
    for (const { answer: _, ...entry } of discarded) onDecision("phone_menu.answer_discarded", entry);
    if (state.ended === "transport") return {};
    return { answer, verified, source: "navigation_v2",
      recovered: Boolean(q) && ["answered","corrected"].includes(state.decisionResult),
      playbackConfirmed: tones.every(tone => tone.playedAt != null) };
  }

  return {
    audio: state.audio, playback: state.mark, transcript, tick,
    finish: () => finished ??= reconcile(),
  };
}
