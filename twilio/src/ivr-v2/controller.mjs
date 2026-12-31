import { announcedKeys } from "../phone-menu.mjs";

const MAX_OVERLAP = 3;

// Find a quote in the transcript and return the whole recorded sentence around
// it. A quote can leave out a "do not" or part of an amount, and no matching rule
// catches every case, so the reader is shown the sentence itself. A quote may
// not span a key.
function recordedSentence(quote, {segments, tones}, evidence) {
  if (typeof quote !== "string" || !/[\p{L}\p{N}]/u.test(quote)) return "";
  const plain = value => value.replace(/[\u2018\u2019]/g,"'").replace(/[\u201c\u201d]/g,'"');
  const pattern = quote.trim().replace(/[\s.,;:!?\u3002\uff0c\uff01\uff1f]+$/u,"").split(/\s+/)
    .map(part => plain(part).replace(/[.*+?^${}()|[\]\\]/g,"\\$&")).join("\\s+");
  const keys = new Set(tones.flatMap(t=>[t.selectedThrough,t.sentThrough,t.playedThrough]));
  let text = "";
  let cited = 0;
  const breaks = [];
  for (const segment of segments) {
    text += segment.text;
    if (keys.has(segment.id)) breaks.push(text.length);
    if (segment.id <= evidence) cited = text.length;
  }
  const matches = [...plain(text).matchAll(new RegExp(pattern,"giu"))]
    .filter(m => !breaks.some(at => at > m.index && at < m.index + m[0].length));
  // The same words can come back in a correction. Use the cited occurrence.
  const found = matches.findLast(m => m.index < cited) ?? matches[0];
  if (!found) return "";
  // A period after a single letter or a short capitalized word may belong to an
  // abbreviation, such as "A.M." or "Dr.".
  // Reading on shows a longer excerpt, which is safer than a cut one.
  const ends = [...text.matchAll(/(?:[!?]|(?<!(?<!\p{L})(?:\p{L}|\p{Lu}\p{L}{1,2}|apt|etc|ext|vs))\.)[.!?]*(?=\s|$)|[\u3002\uff01\uff1f]/gu)].map(m => m.index + m[0].length);
  const start = Math.max(0, ...ends.filter(end => end <= found.index));
  const end = ends.find(at => at >= found.index + found[0].length) ?? text.length;
  return text.slice(start,end).replace(/\s+/g," ").trim();
}

const words = text => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

// "Any other key" is only safe once no later option can claim the chosen digit.
// A digit the menu never told callers to press was chosen that way. It has to
// wait for a pause, or a long repeat of the menu. An announced
// key in wording that announcedKeys() doesn't recognize just waits too.
function impliedTooSoon(key, menu, newer, quiet) {
  if (announcedKeys(menu).includes(key)) return false;
  return menuGoesOn(menu, newer, quiet);
}

// Words the check has not read may hold a better option, so they wait for another
// check. That check says itself when the menu started over. If it keeps hesitating
// on a menu that never pauses, a repeat too long to be a familiar beginning
// settles it, as long as the unread words only carry on that repeat.
const REPLAY_WORDS = 20;
function menuGoesOn(menu, newer, quiet) {
  const added = words(newer);
  if (quiet && !added.length) return false;
  const heard = words(menu);
  // One passage: the same words from elsewhere in the menu are not a continuation.
  const latest = [...heard.slice(-REPLAY_WORDS), ...added];
  return heard.length <= REPLAY_WORDS || !` ${heard.slice(0, -1).join(" ")} `.includes(` ${latest.join(" ")} `);
}

// Shared by the silent call adapter and offline replays. Only a matching
// playback mark confirms a key intent and unlocks the next decision.
// `overlapMs` lets a slow read after a keypress be joined by one with newer
// words, and retries a failed read at once. A transfer offer can expire while a
// single read is still running. The default keeps saved response tapes, which
// were measured one read at a time, in their original order. `confirmStop`
// asks for a second look before a person or voicemail ends the call, which those
// tapes also predate. `reread` reserves one more read for a final one that finds
// no answer. `pickup` means a person ends the silence rather than the call, so
// the second look comes sooner and key 0 is allowed. Only two matching reads, or
// one that the carrier backs, count as `answered`. A voicemail then stays open, so
// that new words can still show a person or a menu taking over.
export function navigation(goal, {requestLimit=120, actionLimit=8, overlapMs=Infinity, confirmStop=false, reread=false, pickup=false}={}) {
  const digits = pickup ? "0123456789" : "123456789";
  const reserved = reread ? 2 : 1;
  const segments = [], tones = [], decisions = [];
  const discarded = [];
  let retained;
  const pending = new Map();
  let issued = 0, issuedAt = 0, lastRead = 0, retried = 0, ended, answered = false, candidate, finalIssued = false, rereadIssued = false;
  // A live read that failed, by the words it covered, and the read retrying one.
  let failed = 0, retry;
  // One read heard a person or voicemail and no answer is in hand. A recorded
  // notice can sound like either, so the next read decides.
  let suspect;
  const lastTone = () => tones.at(-1);
  let lastActivity = 0, lastSound = 0;
  function audio(at) {
    if (!ended) lastActivity = Math.max(lastActivity,at);
  }
  // Sound too soft for the speech check. It only delays a second look.
  function sound(at) {
    if (!ended) lastSound = Math.max(lastSound,at);
  }
  function hear(text, at) {
    // Closing text may invalidate a provisional answer, never reopen actions.
    // A confirmed answer still needs its closing words after a person or
    // voicemail takes over.
    if (ended && (finalIssued || (ended !== "timeout" && ended !== "goal" && !confirmed()))) return;
    if (!text?.trim()) return;
    audio(at);
    segments.push(Object.freeze({id:segments.length+1,at,text}));
  }

  // Steady noise after a menu ends never gets a transcript, so it can only hold
  // back a choice for so long.
  const menuSound = () => Math.min(lastActivity, (segments.at(-1)?.at ?? 0) + 2500);

  const confirmed = () => decisions.at(-1)?.phase === "confirm" && Boolean(candidate);

  // Two reads agreed on voicemail: "current" while it covers every word heard.
  const voicemail = () => !pickup || ended || suspect?.scene !== "voicemail" || !suspect.matched ? undefined
    : suspect.through === segments.length && !pending.size ? "current" : "checking";

  // `human` is the carrier's own verdict that a person answered the phone.
  function request(at,{quiet=false,human=false}={}) {
    // A recorded welcome can resume before the next transcript arrives.
    // Speech only extends this opening check, never a key or a complete answer.
    const last = decisions.at(-1);
    if (voicemail() === "current") return null;
    // No second look is left, and a person may be waiting.
    if (!ended && suspect && !pending.size && issued >= requestLimit-reserved) {
      end(suspect.scene);
      return null;
    }
    if (!ended && !pending.size && ["opening_person","opening_voicemail"].includes(last?.result) && segments.length === lastRead) {
      // Speech always means the welcome is still playing. Softer sound may only
      // be a noisy room, so it cannot hold this up for long.
      const soft = suspect ? Math.min(lastSound + 1700, suspect.at + 5000) : 0;
      // Someone who said hello hears only silence until this settles.
      const greeted = pickup && suspect?.scene === "person";
      if (at < (greeted ? lastActivity + (human ? 700 : 1700) : Math.max(last.resolvedAt + 500, lastActivity + 1700, soft))) return null;
      if (suspect && !suspect.agreed && !(greeted && human)) return snapshot(at,"live");
      end(suspect?.scene ?? "person", !suspect || (greeted && (human || suspect.matched)));
      return null;
    }
    if (ended || issued >= requestLimit-reserved || !segments.length ||
        (lastTone() && lastTone().playedAt == null)) return null;
    // A failed read assessed nothing, so ask again at once, without new words.
    const again = Number.isFinite(overlapMs) && failed > 0 && failed === lastRead;
    if (pending.size) {
      // Never overlap once an answer is in hand. Its checks run in order.
      if (!tones.length || candidate || pending.size >= MAX_OVERLAP ||
          [...pending.values()].some(q => q.phase !== "live")) return null;
      if (again) return retryFailed(at);
      if (at - issuedAt < overlapMs || segments.length === lastRead) return null;
      lastRead = segments.length;
      return snapshot(at,"live");
    }
    // A read-only check never consumes a menu offer. Leave lastRead at
    // the previous live snapshot so even a silent menu gets another turn.
    if (last?.result === "complete_pair" && !currentAnswer()) return snapshot(at,"confirm");
    if (again) return retryFailed(at);
    // The host reports quiet. A retry cannot manufacture a second complete read.
    if (segments.length === lastRead && suspect) {
      // More words are better evidence, so give them a moment. Sound without
      // words cannot hold this up for long.
      if (pickup && suspect.scene === "person" ? at-lastActivity < 700
        : !quiet || (at-Math.max(lastActivity,lastSound) < 1700 && at-suspect.at < 5000)) return null;
    } else if (segments.length === lastRead) {
      const held = last?.result === "better_choice_possible";
      const implied = held || last?.result === "implied_too_soon";
      // Sound can hold back an unannounced digit more than once, so look again each time.
      if (!quiet || at-(held ? menuSound() : lastActivity) < (implied ? 700 : 1700) || (!implied && (retried === lastRead ||
          last?.result !== "wait" || last.scene !== "menu" || last.progress !== "missing"))) return null;
      retried = lastRead;
    }
    lastRead = segments.length;
    return snapshot(at,"live");
  }

  function retryFailed(at) {
    failed = 0;
    const q = snapshot(at,"live");
    // With new words this is a fresh read, which can be retried itself.
    if (segments.length === lastRead) retry = q.id;
    lastRead = segments.length;
    return q;
  }

  function finalRequest(at) {
    if (!ended || finalIssued || !segments.length || currentAnswer()) return null;
    finalIssued = true;
    // A confirmed answer stands even if a person or voicemail then ended the
    // call. Only ask what the closing words change.
    const accepted = confirmed()
      ? Object.freeze({answer:candidate.answer,through:candidate.through}) : undefined;
    return snapshot(at,"final",accepted);
  }

  // The same words can be judged complete on one read and not on the next. When
  // the final read finds no answer or fails, ask once more before the call is lost.
  function rereadRequest(at) {
    if (!reread || rereadIssued || pending.size || decisions.at(-1)?.phase !== "final" ||
        !["unresolved","error"].includes(decisions.at(-1).result)) return null;
    rereadIssued = true;
    return snapshot(at,"reread");
  }

  // No other read agreed on this answer at the end, so it is never reported as verified.
  // Only a procedure counts, with a recorded step quoted from the transcript.
  // The answer is a summary, so the recorded sentence goes with it. In
  // replays, plain facts without a quote let through answers nobody had given.
  function assessReread(q, d, log) {
    const usable = d?.source === "facts" && d.finished === true && typeof d.answer === "string" && d.answer.trim() &&
      Number.isInteger(d.evidence) && d.evidence > 0 && d.evidence <= log.through &&
      d.asks === "procedure" && recordedSentence(d.step,q,d.evidence);
    if (usable) retained = {answer:`${d.answer.trim()} The recording said: "${usable}"`,verified:false};
    log.result = d ? usable ? "reread_answered" : "reread_unresolved" : "error";
    return null;
  }

  function snapshot(at,phase,accepted) {
    const q = Object.freeze({id:++issued,at,phase,goal,...(accepted && {accepted}),segments:Object.freeze([...segments]),
      tones:Object.freeze(tones.map(t=>Object.freeze({...t})))});
    pending.set(q.id, q);
    issuedAt = at;
    return q;
  }

  function mark(id, at) {
    const t = lastTone();
    if (ended || !t || t.id !== id || t.playedAt != null || at < t.sentAt) return false;
    Object.assign(t,{playedAt:at,playedThrough:segments.length});
    return true;
  }

  // Keep every assessed answer that a later read takes away, with the reason.
  function resolve(id, d, at) {
    const q = pending.get(id);
    if (!q) return null;
    pending.delete(id);
    // Each failed read is retried once. A failed retry waits for new words.
    if (!d && q.phase === "live" && id !== retry) failed = Math.max(failed, q.segments.length);
    if (d && q.phase === "live") {
      if (q.segments.length >= failed) failed = 0;
      // The newest assessed words win. An older read cannot act after them.
      for (const older of pending.keys()) if (older < id) pending.delete(older);
    }
    const before = candidate;
    const stage = decisions.findLast(entry => entry.id === before?.request)?.result;
    const intent = assess(q, d, at);
    const log = decisions.at(-1);
    log.held = Boolean(candidate) || log.result === "reread_answered";
    // Live reads reword the same answer often. Only a final read's different
    // answer counts as a replacement.
    const replaced = log.result === "answered" && candidate.answer !== before?.answer;
    if (before && !retained && (!candidate || replaced || log.result === "corrected")) {
      discarded.push({request:before.request,discardedBy:id,stage,reason:replaced ? "replaced" : log.result,answer:before.answer});
    }
    return intent;
  }

  // Closing words can replace a confirmed answer, or leave it in doubt. They
  // never delete it. A correction must differ from the
  // answer and cite words received after it.
  function review(q, d, log) {
    const {answer, through} = q.accepted;
    log.change = d?.change;
    // A "none" that also offers a different answer contradicts itself.
    if (d?.change === "none" && typeof d.answer === "string" && ["",answer].includes(d.answer.trim())) {
      retained = {answer,verified:true};
      log.result = "unchanged";
    } else if (d?.change === "corrected" && typeof d.answer === "string" && d.answer.trim() &&
        d.answer.trim() !== answer && Number.isInteger(d.evidence) && d.evidence > through && d.evidence <= log.through) {
      candidate = {request:q.id,through:log.through,answer:d.answer.trim()};
      log.result = "corrected";
    } else {
      retained = {answer,verified:false};
      log.result = d === undefined ? "retained_after_error" : "retained_unverified";
    }
    return null;
  }

  function assess(q, d, at) {
    const log = {id:q.id,phase:q.phase,requestedAt:q.at,resolvedAt:at,through:q.segments.length,
      receivedThrough:segments.length,scene:d?.scene,transition:d?.transition,
      progress:d?.progress,offer:d?.offer,evidence:d?.evidence,action:d?.action,key:d?.key,access:d?.access};
    decisions.push(log);
    const previous = candidate;
    candidate = undefined;
    if (q.accepted) return review(q, d, log);
    if (q.phase === "reread") return assessReread(q, d, log);
    if (!d) {
      // A pair that never reached confirmation survives only an unavailable
      // final read. A real assessment of the tail takes precedence.
      if (q.phase === "final" && ended === "goal" && d === undefined && previous) {
        retained = {answer:previous.answer,verified:false};
      }
      log.result = retained ? "retained_after_error" : "error";
      // Two failed looks since the first one leave its word standing, even if
      // new words arrived between them.
      if (suspect && q.phase === "live" && ++suspect.failures > 1 && !pending.size) {
        // Before the first key, request() still waits for the welcome to end.
        if (!tones.length) {
          suspect.agreed = true;
          log.result = "opening_" + suspect.scene;
          return null;
        }
        log.result = "stop";
        end(suspect.scene);
      }
      return null;
    }
    // A recording may have supplied everything even as the menu resumes.
    if (d.progress === "complete" && typeof d.answer === "string" && d.answer.trim() &&
        Number.isInteger(d.evidence) && d.evidence > 0 && d.evidence <= log.through) {
      candidate = {request:q.id, through:log.through, answer:d.answer.trim()};
    }
    if (q.phase === "final") {
      log.result = candidate ? "answered" : "unresolved";
      return null;
    }
    // Repeated reads can describe the same recorded welcome. Let request()
    // confirm an opening pickup or voicemail only when both audio and transcript go quiet.
    if (!tones.length && !candidate && (d.scene === "person" || (confirmStop && d.scene === "voicemail"))) {
      const matched = suspect?.scene === d.scene;
      const reads = matched ? suspect.reads + 1 : 1;
      if (confirmStop) suspect = {scene:d.scene, at, through:log.through, failures:0, reads, matched, agreed:pickup ? matched : Boolean(suspect)};
      // Someone who keeps asking "Hello?" never leaves the quiet that request()
      // waits for. A third person check in a row settles it.
      if (pickup && d.scene === "person" && reads > 2) {
        log.result = "stop";
        end("person", true);
        return null;
      }
      log.result="opening_" + d.scene;
      return null;
    }
    // Two reads in a row found the whole answer, so there is nothing left to ask.
    if (pickup && q.phase === "live" && previous && candidate && (d.scene === "person" || d.scene === "voicemail")) {
      suspect = undefined;
      log.result = "complete_pair";
      return null;
    }
    if (!(pickup && q.phase === "confirm" && candidate) && (d.scene === "person" || d.scene === "voicemail")) {
      if (confirmStop && (pickup || !candidate) && (!suspect || (pickup && suspect.scene !== d.scene))) {
        suspect = {scene:d.scene, at, through:log.through, failures:0, reads:1};
        log.result = "stop_unconfirmed";
        return null;
      }
      if (pickup && suspect && d.scene === "voicemail") {
        // The greeting may have just given the answer. Check that before anyone
        // is allowed to leave a message.
        if (candidate) {
          suspect = {scene:d.scene, at, through:log.through, failures:0, reads:1};
          log.result = "stop_unconfirmed";
          return null;
        }
        Object.assign(suspect, {through:log.through, failures:0, matched:true});
        log.result = "voicemail_confirmed";
        return null;
      }
      // Words that arrived during this check may be a menu going on, so read them
      // too. A third person check settles it, or a talkative person waits forever.
      if (pickup && suspect && log.through < segments.length && !suspect.matched) {
        Object.assign(suspect, {through:log.through, failures:0, reads:suspect.reads+1, matched:true});
        log.result = "stop_unconfirmed";
        return null;
      }
      log.result="stop";
      end(d.scene, true);
      return null;
    }
    suspect = undefined;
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
    if (typeof d.key !== "string" || d.key.length !== 1 || !digits.includes(d.key)) failures.push("invalid_digit");
    if (typeof d.route !== "string" || !d.route.trim()) failures.push("missing_route");
    if (tones.length >= actionLimit) failures.push("action_limit");
    if (failures.length) {
      log.result = fresh ? "ineligible" : "no_new_offer";
      return null;
    }
    const menu = q.segments.slice(prior?.sentThrough ?? 0).map(s => s.text).join("");
    const newer = segments.slice(q.segments.length).map(s => s.text).join("");
    // The model says a later choice could fit better, so let the menu finish.
    if (pickup && d.match === "possible" && menuGoesOn(menu, newer, at-menuSound() >= 1200)) {
      failures.push("better_choice_possible");
      log.result = "better_choice_possible";
      return null;
    }
    if (pickup && impliedTooSoon(d.key, menu, newer, at-lastActivity >= 700)) {
      failures.push("implied_too_soon");
      log.result = "implied_too_soon";
      return null;
    }
    const t = {id:tones.length+1, key:d.key,route:d.route,selectedThrough:q.segments.length,
      sentThrough:segments.length,sentAt:at};
    tones.push(t);
    // Reads that started before this key describe the previous menu. Any words
    // only they saw are read again once playback is confirmed.
    pending.clear();
    failed = 0;
    lastRead = q.segments.length;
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

  // `sure` separates an agreed person from a stop that failed reads or a spent
  // budget forced. Only the first may start the voice.
  function end(reason, sure = false) {
    if (ended) return;
    ended=reason;
    answered=sure;
    pending.clear();
  }
  function currentAnswer() {
    return candidate?.through === segments.length ? candidate.answer : undefined;
  }
  function outcome() {
    const current = ended ? currentAnswer() : undefined;
    const answer = current ?? (ended ? retained?.answer : undefined);
    const verified = current ? true : answer ? retained.verified : undefined;
    const played = tones.filter(t=>t.playedAt != null).map(t=>t.key).join("");
    return structuredClone({ended,answered:Boolean(answer),answer,verified,discarded,tones,played,decisions});
  }
  return {audio,sound,hear,request,finalRequest,rereadRequest,mark,resolve,commitGoal,end,outcome,
    awaiting:id=>pending.has(id),
    get ended(){return ended;},
    get answered(){return answered;},
    get voicemail(){return voicemail();},
    get decisionFailures(){return decisions.at(-1)?.failures?.slice();},
    get holdsAnswer(){return Boolean(candidate);},
    get lastRequest(){return decisions.at(-1)?.id;},
    get decisionResult(){return decisions.at(-1)?.result;}
  };
}
