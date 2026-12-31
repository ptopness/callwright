import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import twilio from "twilio";
import { ownerBrief, ownerScreenTwiml, pressKeyLine, TRANSCRIPTION_NOTICE } from "./handoff-brief.mjs";
import { ownerConnectingLine } from "./handoff.mjs";
import { twilioVoice } from "./voice-clips.mjs";
import { ownerAlert } from "./handoff-sms.mjs";
import { isCanonicalE164 } from "./sms-allowlist.mjs";

const HOUR_MS = 3600000;
const STATE_TTL_MS = 5 * HOUR_MS;
const SID = /^CA[0-9a-f]{32}$/i;

export function createHandoffRuleStore(file) {
  return {
    read() {
      try { return JSON.parse(readFileSync(file, "utf8")); }
      catch (error) {
        if (error.code === "ENOENT") return [];
        throw error;
      }
    },
    write(rules) {
      mkdirSync(path.dirname(file), { recursive: true });
      const temp = file + ".tmp";
      writeFileSync(temp, JSON.stringify(rules), { mode: 0o600 });
      renameSync(temp, file);
    },
  };
}

export function createCallbackHandoff({
  target, served = [], principalName, rules, redirect, warm, screenFirst = false,
  onResult, onFinished, onCallerEnded, onAccepted, onDisconnected, onOwnerDial, now = Date.now,
  // A transcript on a direct ring needs REST access to move both phones into a conference.
  client, publicDomain, canTranscribe = () => false, onTranscribe, moveDelayMs = 500, voice = twilioVoice,
}) {
  const enabled = isCanonicalE164(target) && !served.includes(target);
  const name = principalName?.trim();
  const calls = new Map();
  const tokens = new Map();
  const claims = new Set();
  const liveRules = () => rules.read().filter((r) => r.expiresAt > now())
    .map(({ caller, callers, ...r }) => ({ ...r, callers: callers ?? [caller] }));

  function list() {
    return { rules: enabled ? liveRules().map((r) => ({
      rule_id: r.id, caller_numbers: r.callers, label: r.label, evidence: r.evidence,
      expires_at: new Date(r.expiresAt).toISOString(), once: true,
    })) : [] };
  }

  function arm({ caller, callers = [caller], destination, label, evidence, ttlHours = 24 }) {
    if (!enabled || destination !== target) return { status: "target_not_configured" };
    const numbers = [...new Set(callers)].sort();
    if (!numbers.length || numbers.length > 20 || numbers.some((n) =>
      !isCanonicalE164(n) || n === target || served.includes(n))) return { status: "invalid_caller" };
    if (!Number.isInteger(ttlHours) || ttlHours < 1 || ttlHours > 168) return { status: "invalid_expiry" };
    const stored = liveRules();
    const overlapping = stored.find((r) => r.callers.some((n) => numbers.includes(n)));
    if (overlapping) {
      if (claims.has(overlapping.id) || overlapping.callers.length !== numbers.length ||
          !numbers.every((n) => overlapping.callers.includes(n))) {
        return { status: "caller_already_armed", rule_id: overlapping.id };
      }
    } else if (stored.length >= 100) return { status: "rule_limit" };
    const rule = { id: randomUUID(), callers: numbers, label, evidence, expiresAt: now() + ttlHours * HOUR_MS };
    rules.write([...stored.filter((r) => r !== overlapping), rule]);
    return { status: "armed", rule_id: rule.id, expires_at: new Date(rule.expiresAt).toISOString() };
  }

  function cancel(id) {
    if (!enabled) return { status: "handoff_disabled" };
    rules.write(liveRules().filter((r) => r.id !== id));
    return { status: "canceled" };
  }

  function describe(attempt, duplicate = false) {
    return {
      status: duplicate ? "duplicate" : attempt.outcome ?? "connecting",
      ...(duplicate && { attempt_status: attempt.outcome ?? "connecting" }),
      call_id: attempt.call.callId,
      attempt_id: attempt.token,
      phase: attempt.phase,
      source: attempt.source,
      outcome: attempt.outcome,
      duration_seconds: attempt.duration,
      resumed_message_taking: attempt.resumed ?? false,
      retryable: attempt.retryable ?? false,
    };
  }

  function report(attempt) {
    if (attempt.reported) return;
    attempt.reported = true;
    onResult?.(describe(attempt), attempt);
  }

  function start(call, phase, source, key, { rule, label, screening } = {}) {
    const attempt = { call, phase, source, key, rule, label, screening, token: randomUUID() };
    call.current = attempt;
    call.attempts.set(key, attempt);
    call.phase = "dialing";
    tokens.set(attempt.token, attempt);
    if (rule) claims.add(rule.id);
    return attempt;
  }

  function matchingRule({ caller, called }) {
    if (!enabled || !caller || caller === target || served.includes(caller)) return null;
    if (called && !served.includes(called)) return null;
    const rule = liveRules().find((r) => r.callers.includes(caller) && !claims.has(r.id));
    if (!rule) return null;
    return { id: rule.id, label: rule.label || "", evidence: rule.evidence || "" };
  }

  function claim(id) {
    if (id) claims.add(id);
  }

  function release(id) {
    if (id) claims.delete(id);
  }

  function noteRealtime(callId, outcome) {
    const call = calls.get(callId);
    const attempt = call?.current;
    if (!call || !attempt || attempt.outcome || call.phase === "complete") return;
    const missed = outcome === "no_answer" || outcome === "busy" ? "target_no_answer"
      : outcome === "declined" ? "target_declined"
        : outcome === "failed" ? "carrier_error"
          : outcome === "bridged" ? "bridged"
            : "target_unconfirmed";
    attempt.outcome = missed;
    attempt.reported = true;
    attempt.retryable = attempt.source === "saved_rule" ? false : missed !== "bridged";
    call.phase = missed === "bridged" ? "complete" : "answered";
  }

  function track({ callId, caller, called }) {
    if (!enabled || !SID.test(callId || "") || calls.has(callId)) return;
    calls.set(callId, { callId, caller, called, startedAt: now(), phase: "answering", attempts: new Map() });
  }

  function begin({ callId, caller, called }) {
    if (!enabled || !SID.test(callId || "") || caller === target ||
        served.includes(caller) || !served.includes(called)) return null;
    for (const [id, call] of calls) {
      if (now() - call.startedAt < STATE_TTL_MS) continue;
      for (const attempt of call.attempts.values()) {
        tokens.delete(attempt.token);
        if (attempt.rule) claims.delete(attempt.rule.id);
      }
      calls.delete(id);
    }
    const prior = calls.get(callId);
    if (prior) return prior.phase === "dialing" && prior.current.phase === "ringing" ? prior.current : null;
    const rule = liveRules().find((r) => r.callers.includes(caller) && !claims.has(r.id));
    const call = { callId, caller, called, startedAt: now(), phase: "answering", attempts: new Map() };
    calls.set(callId, call);
    return rule ? start(call, "ringing", "saved_rule", "saved", { rule, label: rule.label }) : null;
  }

  function adoptSavedRule(callId, rule) {
    const call = calls.get(callId);
    if (!call || call.current) return;
    const attempt = {
      call, phase: "ringing", source: "saved_rule", key: "saved", token: randomUUID(),
      rule: rule?.id ? { id: rule.id } : null,
    };
    call.current = attempt;
    call.attempts.set("saved", attempt);
    call.phase = "dialing";
  }

  function ready(callId) {
    const call = calls.get(callId);
    if (!call || !["answering", "resuming"].includes(call.phase)) return false;
    const resumed = call.phase === "resuming";
    call.phase = "answered";
    if (resumed) {
      call.current.resumed = true;
      report(call.current);
    }
    return resumed;
  }

  function canConnect(callId) {
    const call = calls.get(callId);
    return Boolean((warm || redirect) && call?.phase === "answered" && !call.parentEnded && (!call.current || call.current.retryable));
  }

  function connect(request) {
    if (screenFirst && enabled && request.destination === target) {
      const current = calls.get(request.callId)?.current;
      return current ? describe(current, true) : { status: "caller_request_required" };
    }
    return connectAnswered(request);
  }

  function connectScreened(callId, screening) {
    if (!screenFirst || !screening) return { status: "caller_request_required" };
    return connectAnswered({ callId, destination: target, key: "screened-caller", screening });
  }

  function connectAnswered({ callId, destination, key = "default", label, screening }) {
    if (!enabled || destination !== target) return { status: "target_not_configured" };
    const call = calls.get(callId);
    const prior = call?.attempts.get(key);
    if (prior) return describe(prior, true);
    if (!call || call.phase === "complete" || call.parentEnded) return { status: "call_ended_before_request" };
    if (call.current && !call.current.retryable) return describe(call.current, true);
    if (!canConnect(callId)) return { status: "call_not_ready" };
    const attempt = start(call, "answered", screening ? "screened_caller" : "agent", key, { label, screening });
    attempt.destination = destination;
    return Promise.resolve().then(() => warm ? warm.start(attempt) : redirect(attempt)).then((result) => {
      if (attempt.outcome) return describe(attempt);
      if (result === "redirected") return describe(attempt);
      if (result === "ended") {
        end(callId);
        onCallerEnded?.(call, describe(attempt));
      } else if (result === "rejected" || result === "retryable") {
        call.phase = "answered";
        attempt.outcome = "carrier_error";
        attempt.retryable = result === "retryable";
        report(attempt);
      } else {
        // The update might have reached Twilio. Keep the reservation and wait
        // for its callbacks rather than allowing a second ring.
        return { ...describe(attempt), status: "redirect_unconfirmed" };
      }
      return describe(attempt);
    }).catch(() => ({ ...describe(attempt), status: "redirect_unconfirmed" }));
  }

  const briefFor = (attempt) => ownerBrief({ source: attempt.source, label: attempt.label, evidence: attempt.rule?.evidence });
  const offerTranscript = (attempt) => attempt.transcribeOffered ??= Boolean(client && canTranscribe());

  function voiceResponse(attempt) {
    voice.prepare(briefFor(attempt), pressKeyLine(offerTranscript(attempt)), ownerConnectingLine(true), TRANSCRIPTION_NOTICE);
    const response = new twilio.twiml.VoiceResponse();
    const base = "/handoff/" + attempt.token;
    if (attempt.phase === "answered") {
      response.say(name ? `I'm trying ${name} now. One moment, please.` : "One moment while I try to connect you.");
    }
    response.dial({ answerOnBridge: true, timeout: 17, action: base + "/done" })
      .number({ url: base + "/screen", statusCallback: base + "/leg-status",
        statusCallbackEvent: onOwnerDial ? ["initiated", "completed"] : ["completed"] }, target);
    return response.toString();
  }

  function screen(token) {
    const attempt = tokens.get(token);
    if (attempt?.call.phase === "dialing" && !attempt.outcome && !attempt.accepted) {
      return ownerScreenTwiml({
        brief: briefFor(attempt),
        action: "/handoff/" + token + "/accept",
        transcribe: offerTranscript(attempt),
      });
    }
    const response = new twilio.twiml.VoiceResponse();
    response.hangup();
    return response.toString();
  }

  function accept(token, digits, ownerSid) {
    const response = new twilio.twiml.VoiceResponse();
    const attempt = tokens.get(token);
    // 1 joins with a transcript where one is possible, and 3 joins without one.
    const withTranscript = digits === "1" && attempt?.transcribeOffered && SID.test(ownerSid || "") && canTranscribe();
    if (digits === "3" && attempt?.transcribeOffered) digits = "1";
    if (attempt?.call.phase === "dialing" && !attempt.outcome && digits === "1" && !attempt.declined) {
      if (withTranscript && !attempt.accepted) startTranscriptMove(attempt, ownerSid);
      if (attempt.transcript) {
        attempt.accepted = true;
        // Holds the owner while their leg is moved. If Twilio refuses the move,
        // this ends and the two are connected as if they had pressed 3.
        response.pause({ length: 5 });
        return response.toString();
      }
      if (!attempt.accepted && /^CA[0-9a-f]{32}$/i.test(ownerSid || "")) onAccepted?.(attempt.call, ownerSid);
      attempt.accepted = true;
    } else if (digits !== "1" && digits !== "2" && !attempt?.declined) {
      return screen(token);   // any other key repeats the prompt
    } else {
      if (attempt?.call.phase === "dialing" && !attempt.outcome && digits === "2" && !attempt.accepted) attempt.declined = true;
      response.hangup();
    }
    return response.toString();
  }

  // Joining with a transcript. On this path Twilio joins the two phones itself, so nothing can be
  // said to the caller. Moving the owner's leg to a conference ends that Dial,
  // which asks us what to do with the caller: play the notice, then join them.
  // The caller hears ringing until then. Key 3 never comes through here.
  function startTranscriptMove(attempt, ownerSid) {
    const t = attempt.transcript = { ownerSid, joined: new Set() };
    t.timer = setTimeout(() => void dropToMessage(attempt), 15_000).unref();
    // Let Twilio start the TwiML from this key press before replacing it.
    t.moved = new Promise((resolve) => setTimeout(resolve, moveDelayMs)).then(async () => {
      if (attempt.outcome || t.ownerEnded) return;
      const xml = new twilio.twiml.VoiceResponse();
      xml.say(ownerConnectingLine(true));
      conference(xml.dial(), attempt, "owner");
      try {
        await client().calls(ownerSid).update({ twiml: voice.render(xml.toString()) });
      } catch (error) {
        const refused = error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status);
        if (!refused) return;   // It may have landed. The callbacks or the timer will tell.
        clearTimeout(t.timer);
        attempt.transcript = null;
        if (!attempt.outcome && !t.ownerEnded) onAccepted?.(attempt.call, ownerSid);
      }
    });
  }

  function conference(dial, attempt, role) {
    dial.conference({
      beep: "false", waitUrl: "", startConferenceOnEnter: true, endConferenceOnExit: true, participantLabel: role,
      statusCallback: "https://" + publicDomain + "/handoff/" + attempt.token + "/room", statusCallbackMethod: "POST",
      statusCallbackEvent: ["join", "end"],
    }, "callwright-direct-" + attempt.token);
  }

  async function moveCaller(attempt, finish) {
    const t = attempt.transcript;
    await t.moved;
    if (t.ownerEnded && !attempt.outcome) attempt.transcript = null;
    if (attempt.transcript !== t || attempt.outcome) {
      clearTimeout(t.timer);
      return finish();
    }
    t.callerMoving = true;
    const xml = new twilio.twiml.VoiceResponse();
    xml.say(TRANSCRIPTION_NOTICE);
    conference(xml.dial({ action: "/handoff/" + attempt.token + "/room-done" }), attempt, "caller");
    return t.notice = voice.render(xml.toString());
  }

  function missOwner(attempt) {
    clearTimeout(attempt.transcript.timer);
    if (attempt.rule) claims.delete(attempt.rule.id);
    attempt.outcome = "target_unconfirmed";
    attempt.call.phase = "resuming";
    attempt.call.resumingAt = now();
  }

  // The owner left, or the two never met. Give the caller to message-taking.
  async function dropToMessage(attempt) {
    const t = attempt.transcript;
    if (!t || t.startedAt || attempt.outcome) return;
    missOwner(attempt);
    try {
      await client().calls(attempt.call.callId).update({
        url: "https://" + publicDomain + "/twiml?handoff_fallback=1", method: "POST",
      });
    } catch {
      attempt.outcome = "caller_hung_up";
      end(attempt.call.callId);
      onCallerEnded?.(attempt.call, describe(attempt));
    }
    if (t.ownerEnded) return;
    try { await client().calls(t.ownerSid).update({ status: "completed" }); } catch { /* already gone */ }
  }

  function finishBridged(attempt, duration) {
    const { call } = attempt;
    if (attempt.outcome) return;
    if (attempt.rule) {
      claims.delete(attempt.rule.id);
      cancel(attempt.rule.id);
    }
    call.phase = "complete";
    attempt.outcome = "bridged";
    if (Number.isInteger(duration) && duration >= 0) attempt.duration = duration;
    report(attempt);
    onFinished?.(call, describe(attempt));
  }

  function finishTranscribed(attempt, at) {
    onDisconnected?.(attempt.call.callId);
    finishBridged(attempt, Math.max(0, Math.round((at - attempt.transcript.startedAt) / 1000)));
  }

  function roomEvent(token, body) {
    const attempt = tokens.get(token);
    const t = attempt?.transcript;
    if (!t || attempt.outcome) return;
    const at = Date.parse(body.Timestamp) || Date.now();
    if (body.StatusCallbackEvent === "participant-join" && !t.ownerEnded) {
      if (t.room && t.room !== body.ConferenceSid) return;
      t.room = body.ConferenceSid;
      if ([t.ownerSid, attempt.call.callId].includes(body.CallSid)) t.joined.add(body.CallSid);
      if (t.joined.size < 2 || t.startedAt) return;
      clearTimeout(t.timer);
      t.startedAt = at;
      // If Twilio could not get the recorded notice, the caller did not hear it.
      if (voice.fetched(t.notice)) onTranscribe?.(attempt.call, t.ownerSid);
      else onAccepted?.(attempt.call, t.ownerSid);
    } else if (body.StatusCallbackEvent === "conference-end" && t.room === body.ConferenceSid) {
      if (t.startedAt) return finishTranscribed(attempt, at);
      t.ownerEnded = true;
      if (t.callerMoving) void dropToMessage(attempt);
    }
  }

  // The caller's side of the conference is over.
  function roomDone(token, callId) {
    const attempt = tokens.get(token);
    if (!attempt?.transcript || attempt.call.callId !== callId) return null;
    const response = new twilio.twiml.VoiceResponse();
    if (attempt.transcript.startedAt && !attempt.outcome) finishTranscribed(attempt, Date.now());
    if (!attempt.outcome) missOwner(attempt);
    if (attempt.call.phase === "resuming") response.redirect("/twiml?handoff_fallback=1");
    else response.hangup();
    return response.toString();
  }

  function done(token, callId, status, bridged, duration) {
    const attempt = tokens.get(token);
    if (!attempt || attempt.call.callId !== callId) return null;
    const { call } = attempt;
    if (attempt.transcript && !attempt.outcome && !call.parentEnded && status !== "canceled") {
      return moveCaller(attempt, () => done(token, callId, status, bridged, duration));
    }
    const response = new twilio.twiml.VoiceResponse();
    if (attempt.accepted) onDisconnected?.(callId);
    if (call.phase === "complete" || attempt.outcome === "bridged") {
      response.hangup();
      return response.toString();
    }
    if (call.current !== attempt || (attempt.outcome && call.phase !== "resuming")) return response.toString();
    if (!attempt.outcome) {
      if (attempt.rule) claims.delete(attempt.rule.id);
      if (attempt.accepted && bridged === true) {
        finishBridged(attempt, duration);
        response.hangup();
        return response.toString();
      }
      if (call.parentEnded || status === "canceled") {
        end(callId);
        onCallerEnded?.(call, describe(attempt));
        response.hangup();
        return response.toString();
      }
      attempt.outcome = attempt.declined ? "target_declined"
        : status === "no-answer" || status === "busy" ? "target_no_answer"
          : status === "failed" ? "carrier_error" : "target_unconfirmed";
      call.phase = "resuming";
      call.resumingAt = now();
    }
    response.redirect("/twiml?handoff_fallback=1");
    return response.toString();
  }

  function settleWarm(attempt, outcome, { duration, resuming = false, retryable = false } = {}) {
    const { call } = attempt;
    if (call.current !== attempt || call.phase === "complete" || attempt.outcome) return false;
    attempt.outcome = outcome;
    attempt.duration = duration;
    attempt.retryable = retryable;
    call.phase = resuming ? "resuming" : outcome === "bridged" || outcome === "caller_hung_up" ? "complete" : "answered";
    if (resuming) call.resumingAt = now();
    else report(attempt);
    if (outcome === "bridged") onFinished?.(call, describe(attempt));
    if (outcome === "caller_hung_up") onCallerEnded?.(call, describe(attempt));
    return true;
  }

  function end(callId) {
    const call = calls.get(callId);
    if (!call || call.phase === "complete") return;
    const attempt = call.current;
    if (attempt?.warm?.startedAt && !attempt.outcome) return;
    clearTimeout(call.parentTimer);
    clearTimeout(attempt?.legTimer);
    clearTimeout(attempt?.transcript?.timer);
    call.phase = "complete";
    if (!attempt) return;
    if (attempt.rule) claims.delete(attempt.rule.id);
    attempt.outcome ??= "caller_hung_up";
    void warm?.cancel(attempt);
    report(attempt);
  }

  function parentEnded(token, callId) {
    const attempt = tokens.get(token);
    const call = attempt?.call;
    if (!call || call.callId !== callId || call.parentEnded || call.phase === "complete") return;
    call.parentEnded = true;
    // Twilio can deliver the parent and Dial callbacks in either order. Give
    // DialBridged precedence if the two legs actually joined.
    call.parentTimer = setTimeout(() => {
      if (call.phase === "complete") return;
      if (attempt.warm?.startedAt) {
        settleWarm(attempt, "bridged", { duration: Math.max(0, Math.round((Date.now() - attempt.warm.startedAt) / 1000)) });
        return;
      }
      end(callId);
      onCallerEnded?.(call, describe(attempt));
    }, 2500).unref();
  }

  function legEnded(token, parentCallId, status) {
    const attempt = tokens.get(token);
    const call = attempt?.call;
    if (!call || call.callId !== parentCallId || call.current !== attempt || attempt.outcome || attempt.legTimer) return;
    if (attempt.accepted) onDisconnected?.(parentCallId);
    const t = attempt.transcript;
    if (t) {
      t.ownerEnded = true;
      if (t.callerMoving && !t.startedAt) return void dropToMessage(attempt);
    }
    // A child status is weaker than the parent Dial result. Release a stranded
    // attempt if Twilio closes the leg without sending the Dial callback.
    attempt.legTimer = setTimeout(() => {
      if (call.phase !== "dialing" || attempt.outcome) return;
      if (t?.startedAt) return finishTranscribed(attempt, Date.now() - 5000);
      attempt.outcome = status === "no-answer" || status === "busy" ? "target_no_answer"
        : status === "canceled" ? "caller_hung_up"
          : status === "failed" ? "carrier_error" : "target_unconfirmed";
      end(call.callId);
      onCallerEnded?.(call, describe(attempt));
    }, 5000).unref();
  }

  function bridge(token, callId) {
    const attempt = tokens.get(token);
    return attempt?.call.callId === callId && attempt.call.current === attempt &&
      attempt.call.phase === "dialing" ? voiceResponse(attempt) : null;
  }

  return {
    // A saved-rule caller rings the owner straight from Twilio, with no agent call.
    // After a miss they are "resuming" until message-taking picks them up, within
    // seconds. They may also hang up or be turned away then, which nothing reports.
    // Twilio ends any call at four hours, so an older entry only missed its callback.
    connecting: () => [...calls.values()].some((call) =>
      call.phase === "dialing" ? now() - call.startedAt < 4 * HOUR_MS
        : call.phase === "resuming" && now() - call.resumingAt < 60_000),
    enabled, arm, list, cancel, begin, ready, connect, voiceResponse, screen, accept, done, roomEvent, roomDone, end, bridge, parentEnded, legEnded,
    matchingRule, claim, release, track, adoptSavedRule, noteRealtime,
    legInitiated(token, body) {
      const a = tokens.get(token);
      if (!onOwnerDial || !a || a.call.parentEnded || a.legTimer || a.call.current !== a ||
          a.call.phase !== "dialing" || a.outcome || a.notified ||
          body.ParentCallSid !== a.call.callId || !SID.test(body.CallSid || "") || body.To !== target) return;
      a.notified = true;
      onOwnerDial(ownerAlert({ to: target, source: a.source, call: { callerId: a.call.caller } }));
    },
    screenFirst: enabled && screenFirst, canConnect, connectScreened, settleWarm,
    warmRoute(token, step, body) {
      return warm ? warm.handle(tokens.get(token), step, body) : null;
    },
    missed(callId) {
      const call = calls.get(callId);
      return call?.phase === "resuming" ? describe(call.current) : undefined;
    },
  };
}

export function registerHandoffRoutes(fastify, handoff, { authToken, publicDomain }, voice = twilioVoice) {
  const authenticated = (req) => {
    const sig = req.headers["x-twilio-signature"];
    return typeof sig === "string" && twilio.validateRequest(authToken, sig, "https://" + publicDomain + req.url, req.body ?? {});
  };
  fastify.post("/handoff/:token/:step", async (req, reply) => {
    if (!authenticated(req)) return reply.code(403).send("Invalid Twilio signature");
    const { token, step } = req.params;
    const body = req.body ?? {};
    if (step.startsWith("warm-")) {
      const xml = handoff.warmRoute(token, step.slice(5), body);
      if (xml === undefined) return reply.code(204).send();
      if (xml === null) return reply.code(404).send("Unknown handoff");
      return reply.type("text/xml").send(voice.render(xml));
    }
    const { CallSid, ParentCallSid, CallStatus, DialCallStatus, DialBridged, DialCallDuration, Digits } = body;
    if (step === "leg-status") {
      if (CallStatus === "initiated") handoff.legInitiated(token, body);
      if (["completed", "failed", "canceled", "no-answer", "busy"].includes(CallStatus)) handoff.legEnded(token, ParentCallSid, CallStatus);
      return reply.code(204).send();
    }
    if (step === "status") {
      if (["completed", "failed", "canceled", "no-answer", "busy"].includes(CallStatus)) handoff.parentEnded(token, CallSid);
      return reply.code(204).send();
    }
    if (step === "room") {
      handoff.roomEvent(token, body);
      return reply.code(204).send();
    }
    const xml = step === "screen" ? handoff.screen(token)
      : step === "accept" ? handoff.accept(token, Digits, CallSid)
        : step === "bridge" ? handoff.bridge(token, CallSid)
          : step === "room-done" ? handoff.roomDone(token, CallSid)
          : step === "done" ? await handoff.done(token, CallSid, DialCallStatus, DialBridged === "true", Number.parseInt(DialCallDuration, 10)) : null;
    if (!xml) return reply.code(404).send("Unknown handoff");
    return reply.type("text/xml").send(voice.render(xml));
  });
  return authenticated;
}
