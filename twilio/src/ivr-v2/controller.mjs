// Shared by the silent call adapter and offline replays. Only a matching
// playback mark confirms a key intent and unlocks the next decision.
export function navigation(goal, {requestLimit=120, actionLimit=8}={}) {
  const segments = [], tones = [], decisions = [];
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
    if (!d) { log.result="error"; return null; }
    // A recording may have supplied everything even as the menu resumes.
    if (d.progress === "complete" && typeof d.answer === "string" && d.answer.trim() &&
        Number.isInteger(d.evidence) && d.evidence > 0 && d.evidence <= log.through) {
      candidate = {through:log.through, answer:d.answer.trim()};
    }
    if (q.phase === "final") {
      log.result = candidate ? "answered" : "unresolved";
      return null;
    }
    if (d.scene === "person" && !tones.length && !candidate &&
        !decisions.some(read=>read.result==="opening_person")) {
      log.result="opening_person";
      return null;
    }
    if (d.scene === "person" || d.scene === "voicemail") {
      log.result="stop";
      end(d.scene);
      return null;
    }
    if (candidate) {
      // Stop listening on two growing complete reads. Publication still
      // requires currentAnswer(), including any correction in the tail.
      if (previous && previous.through < candidate.through) {
        log.result="goal";
        end("goal");
      } else log.result="provisional";
      return null;
    }
    if (d.action !== "press") { log.result="wait"; return null; }
    const prior=lastTone();
    // The mark alone is insufficient. Require a different decision supported
    // by a post-send offer. The matching mark gates the request, not the
    // speech. A fast IVR can start its submenu while the mark is in flight.
    const fresh = d.transition === (prior ? "new" : "initial") &&
      Number.isInteger(d.offer) && d.offer > (prior?.sentThrough ?? 0) && d.offer <= q.segments.length;
    if (!fresh || d.scene !== "menu" || d.access !== "public" ||
        !["missing","partial"].includes(d.progress) || typeof d.key !== "string" ||
        d.key.length !== 1 || !"123456789".includes(d.key) ||
        typeof d.route !== "string" || !d.route.trim() || tones.length >= actionLimit) {
      log.result = fresh ? "ineligible" : "no_new_offer";
      return null;
    }
    const t = {id:tones.length+1, key:d.key,route:d.route,selectedThrough:q.segments.length,
      sentThrough:segments.length,sentAt:at};
    tones.push(t);
    log.result="sent";
    return {id:t.id,key:t.key};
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
    const answer = ended ? currentAnswer() : undefined;
    const played = tones.filter(t=>t.playedAt != null).map(t=>t.key).join("");
    return structuredClone({ended,answered:Boolean(answer),answer,tones,played,decisions});
  }
  return {audio,hear,request,finalRequest,mark,resolve,end,outcome,
    get ended(){return ended;},
    get decisionResult(){return decisions.at(-1)?.result;}
  };
}
