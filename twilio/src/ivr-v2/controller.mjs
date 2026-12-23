// Shared by the silent call adapter and offline replays. Only a matching
// playback mark confirms a key intent and unlocks the next decision.
export function navigation(goal, {requestLimit=120, actionLimit=8}={}) {
  const segments = [], tones = [], decisions = [];
  let retainedAnswer;
  let issued = 0, lastRead = 0, retried = 0, pending, ended, candidate, finalIssued = false;
  const lastTone = () => tones.at(-1);
  let lastActivity = 0;
  function audio(at) {
    if (!ended) lastActivity = Math.max(lastActivity,at);
  }
  function hear(text, at) {
    // Closing text may invalidate a provisional answer, never reopen actions.
    if (ended && (finalIssued || (ended !== "timeout" && ended !== "goal"))) return;
    if (!text?.trim()) return;
    audio(at);
    segments.push(Object.freeze({id:segments.length+1,at,text}));
  }

  function request(at,{quiet=false}={}) {
    // A recorded welcome can resume before the next transcript arrives.
    // Speech only extends this opening check, never a key or a complete answer.
    const last = decisions.at(-1);
    if (!ended && last?.result === "opening_person" && segments.length === lastRead) {
      if (at >= Math.max(last.resolvedAt + 500, lastActivity + 1700)) end("person");
      return null;
    }
    if (ended || pending || issued >= requestLimit-1 || !segments.length ||
        (lastTone() && lastTone().playedAt == null)) return null;
    // A read-only check never consumes a menu offer. Leave lastRead at
    // the previous live snapshot so even a silent menu gets another turn.
    if (last?.result === "complete_pair" && !currentAnswer()) return snapshot(at,"confirm");
    // The host reports quiet. A retry cannot manufacture a second complete read.
    if (segments.length === lastRead) {
      if (!quiet || at-lastActivity < 1700 || retried === lastRead || last?.result !== "wait" ||
          last.scene !== "menu" || last.progress !== "missing") return null;
      retried = lastRead;
    }
    lastRead = segments.length;
    return snapshot(at,"live");
  }

  function finalRequest(at) {
    if (!ended || finalIssued || !segments.length || currentAnswer()) return null;
    finalIssued = true;
    return snapshot(at,"final");
  }

  function snapshot(at,phase) {
    pending = Object.freeze({id:++issued,at,phase,goal,segments:Object.freeze([...segments]),
      tones:Object.freeze(tones.map(t=>Object.freeze({...t})))});
    return pending;
  }

  function mark(id, at) {
    const t = lastTone();
    if (ended || !t || t.id !== id || t.playedAt != null || at < t.sentAt) return false;
    Object.assign(t,{playedAt:at,playedThrough:segments.length});
    return true;
  }

  function resolve(id, d, at) {
    if (!pending || pending.id !== id) return null;
    const q = pending;
    pending = null;
    const log = {id,phase:q.phase,requestedAt:q.at,resolvedAt:at,through:q.segments.length,
      receivedThrough:segments.length,scene:d?.scene,transition:d?.transition,
      progress:d?.progress,offer:d?.offer,evidence:d?.evidence,action:d?.action,key:d?.key,access:d?.access};
    decisions.push(log);
    const previous = candidate;
    candidate = undefined;
    if (!d) {
      // Only a committed goal survives an unavailable final read. A real
      // assessment of the tail, even a partial one, always takes precedence.
      if (q.phase === "final" && ended === "goal" && d === undefined) retainedAnswer = previous?.answer;
      log.result = retainedAnswer ? "retained_after_error" : "error";
      return null;
    }
    // A recording may have supplied everything even as the menu resumes.
    if (d.progress === "complete" && typeof d.answer === "string" && d.answer.trim() &&
        Number.isInteger(d.evidence) && d.evidence > 0 && d.evidence <= log.through) {
      candidate = {through:log.through, answer:d.answer.trim()};
    }
    if (q.phase === "final") {
      log.result = candidate ? "answered" : "unresolved";
      return null;
    }
    // Repeated reads can describe the same recorded welcome. Let request()
    // confirm opening pickup only when both audio and transcript go quiet.
    if (d.scene === "person" && !tones.length && !candidate) {
      log.result="opening_person";
      return null;
    }
    if (d.scene === "person" || d.scene === "voicemail") {
      log.result="stop";
      end(d.scene);
      return null;
    }
    if (q.phase === "confirm") {
      log.result = candidate ? "confirmed" : "resume";
      if (candidate) end("goal");
      return null;
    }
    if (candidate) {
      log.result = previous && previous.through < candidate.through ? "complete_pair" : "provisional";
      return null;
    }
    if (d.action !== "press") { log.result="wait"; return null; }
    const prior=lastTone();
    // The mark alone is insufficient. Require a different decision supported
    // by a post-send offer. The matching mark gates the request, not the
    // speech. A fast IVR can start its submenu while the mark is in flight.
    const failures = log.failures = [];
    if (d.transition !== (prior ? "new" : "initial")) failures.push("transition_mismatch");
    if (!Number.isInteger(d.offer) || d.offer <= 0 || d.offer > q.segments.length) failures.push("offer_not_in_snapshot");
    else if (d.offer <= (prior?.sentThrough ?? 0)) failures.push("offer_before_send");
    const fresh = failures.length === 0;
    if (d.scene !== "menu") failures.push("not_menu");
    if (d.access !== "public") failures.push("non_public");
    if (!["missing","partial"].includes(d.progress)) failures.push("invalid_progress");
    if (typeof d.key !== "string" || d.key.length !== 1 || !"123456789".includes(d.key)) failures.push("invalid_digit");
    if (typeof d.route !== "string" || !d.route.trim()) failures.push("missing_route");
    if (tones.length >= actionLimit) failures.push("action_limit");
    if (failures.length) {
      log.result = fresh ? "ineligible" : "no_new_offer";
      return null;
    }
    const t = {id:tones.length+1, key:d.key,route:d.route,selectedThrough:q.segments.length,
      sentThrough:segments.length,sentAt:at};
    tones.push(t);
    log.result="sent";
    return {id:t.id,key:t.key};
  }

  // The provider may receive new text between resolve() and its next tick.
  // Only commit the fast path at that tick. A completed read-only check
  // already authorized hangup and must not chase a continuing recording.
  function commitGoal() {
    if (!ended && decisions.at(-1)?.result === "complete_pair" && currentAnswer()) end("goal");
    return ended === "goal";
  }

  function end(reason) {
    if (ended) return;
    ended=reason;
    pending=null;
  }
  function currentAnswer() {
    return candidate?.through === segments.length ? candidate.answer : undefined;
  }
  function outcome() {
    const answer = ended ? currentAnswer() ?? retainedAnswer : undefined;
    const played = tones.filter(t=>t.playedAt != null).map(t=>t.key).join("");
    return structuredClone({ended,answered:Boolean(answer),answer,tones,played,decisions});
  }
  return {audio,hear,request,finalRequest,mark,resolve,commitGoal,end,outcome,
    get ended(){return ended;},
    get decisionFailures(){return decisions.at(-1)?.failures?.slice();},
    get decisionResult(){return decisions.at(-1)?.result;}
  };
}
