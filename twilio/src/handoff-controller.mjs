// Applies handoff decisions to Twilio. Until the owner accepts, caller-facing
// speech is realtime commentary. A caller TwiML update that contains <Say> is
// sent only when the command is marked fallback.
import twilio from "twilio";
import { randomUUID } from "node:crypto";
import {
  CALLER_HOLD_PATH, CALL_ENDED_LINE, callEndedTwiml, callerBridgeLine, callerHoldTwiml, conferenceName, conferenceStatusUrl, conferenceTwiml, containsSay, ownerConnectingLine, fallbackSayTwiml,
  askedToHold, handoffLineSpoken, handoffSnapshot, initialHandoffState, reduceHandoff, suppressInboundIdle,
} from "./handoff.mjs";
import { hasDisclosed } from "./disclosure.mjs";
import { ownerBrief, ownerScreenTwiml, pressKeyLine } from "./handoff-brief.mjs";
import { twilioVoice } from "./voice-clips.mjs";
import { ownerAlert } from "./handoff-sms.mjs";

const UNMUTE_LIMIT_MS = 15_000;
export const OWNER_STATUS_PATH = "/handoff/owner-status";

function defaultTelephony({ accountSid, apiKey, apiSecret }) {
  const client = twilio(apiKey, apiSecret, { accountSid });
  return {
    async dial(params) {
      const call = await client.calls.create(params);
      return call.sid;
    },
    async update(sid, twiml, extra) {
      await client.calls(sid).update({ twiml, ...(extra || {}) });
    },
    async hangup(sid) {
      await client.calls(sid).update({ status: "completed" });
    },
    async unmute(conferenceSid, sid) {
      await client.conferences(conferenceSid).participants(sid).update({ muted: false });
    },
  };
}

export function createHandoffController({
  enabled = false,
  principalName = "",
  ownerNumber = "",
  fromNumber = "",
  publicDomain = "",
  authToken = "",
  accountSid = "",
  apiKey = "",
  apiSecret = "",
  rules = null,
  log = () => {},
  modelSend = () => {},
  modelInstruct = () => {},
  telephony = null,
  schedule = (fn, ms) => setTimeout(fn, ms),
  getStreamSid = () => null,
  onCallerCompleted = null,
  onOwnerDial,
  onConnected = null,
  canTranscribe = () => false,
  // Resolves once nobody would be cut off by moving the other person.
  untilPause = null,
  // The assistant's own place in the conference: bring(call, name, statusUrl) invites it,
  // or resolves to null. event() gets every conference callback.
  assistant = null,
  onChange = null,
  screenFirst = false,
  timing = {},
  voice = twilioVoice,
} = {}) {
  const phone = telephony || (enabled && accountSid ? defaultTelephony({ accountSid, apiKey, apiSecret }) : null);
  const holdUrl = publicDomain ? `https://${publicDomain}${CALLER_HOLD_PATH}` : "";
  let state = null;
  let ownerSid = null;
  let replySoFar = { text: "", from: 0, at: 0, disclose: false };   // to the person who just answered
  let room;
  // The owner joined muted. They are heard once the introduction is over.
  // Staying muted would ruin the call, so this keeps trying.
  function unmuteOwner() {
    if (!room?.muted || room.unmuting || !ownerSid) return;
    room.unmuting = true;
    const current = room, place = room.sid, sid = ownerSid, attemptId = state?.attemptId;
    void (async () => {
      for (let tries = 1; tries <= 120 && room === current && ownerSid === sid; tries++) {
        try {
          await phone.unmute(place, sid);
          current.muted = false;
          log("handoff.owner_unmuted", { attemptId });
          return;
        } catch (error) {
          if (error?.status === 404) return;   // they already left
          log("handoff.unmute_failed", { attemptId, tries });
          await new Promise((resolve) => setTimeout(resolve, Math.min(250 * tries, 5000)).unref());
        }
      }
      current.unmuting = false;
    })();
  }
  function notifyConnected() {
    if (!room || room.connected || state?.phase !== "bridged" || !ownerSid ||
        !room.legs.has(ownerSid) || !room.legs.has(state.callSid)) return;
    room.connected = true;
    if (!room.seat) unmuteOwner();   // nobody introduces them, a recorded line already did
    // If Twilio could not get the recorded notice, the other person did not hear it.
    onConnected?.(callRef, ownerSid, { transcribe: transcribe && voice.fetched(callerBridgeXml),
      ...(room.seat && { seat: room.seat, ownerName: callRef?.ownerName, unmuteOwner }) });
  }
  let callRef = null;
  let resumedAtMs = 0;
  let ownerTwiml = "";
  let acceptedTwiml = "";
  let arriving = null;   // the assistant's place, asked for while Twilio checks who picked up
  let promptedFor = null;   // the attempt whose owner already has instructions from us
  const endedEarly = new Set();   // attempts whose owner is to hear that the call ended
  function endEarly(attemptId) {
    endedEarly.add(attemptId);
    if (endedEarly.size > 20) endedEarly.delete(endedEarly.values().next().value);   // only late callbacks need these
  }
  let invitedFor = null, readyPlace = null;   // one invitation per attempt, even when it fails
  let transcribeOffered = false;
  let transcribe = false;
  let callerBridgeXml = "";
  let pendingCallerBridge = null;
  const idempotency = new Map();
  const cancelLateLegs = new Set();
  const callerStatusAttempts = new Set();
  const legTails = new Map();

  // Twilio applies the last update that reaches it. A hold started when the
  // media session drops must not land after the conference redirect.
  function afterLeg(sid, task) {
    const previous = legTails.get(sid);
    const start = () => {
      try { return Promise.resolve(task()); }
      catch (err) { return Promise.reject(err); }
    };
    // An idle leg starts immediately. A leg with an update still in flight
    // waits, so a later conference redirect cannot be overtaken by a hold.
    const run = previous ? previous.catch(() => {}).then(start) : start();
    const settled = run.then(() => {
      if (legTails.get(sid) === settled) legTails.delete(sid);
    }, () => {
      if (legTails.get(sid) === settled) legTails.delete(sid);
    });
    legTails.set(sid, settled);
    return run;
  }

  function snapshot(now = Date.now()) {
    const view = handoffSnapshot(state, now);
    if (callRef && view) callRef.handoffSnapshot = view;
    return view;
  }

  async function applyTelephony(cmd, forcedSid) {
    if (cmd.type === "hangup_owner") {
      const sid = forcedSid || ownerSid;
      if (!sid) {
        if (state?.attemptId) cancelLateLegs.add(state.attemptId);
        return;
      }
      if (!phone) return;
      const tell = cmd.tell && endedEarly.has(state.attemptId);
      // Twilio is still checking who answered, and asks what to do next.
      if (tell && promptedFor !== state.attemptId) return;
      await afterLeg(sid, async () => {
        try {
          if (tell) return await phone.update(sid, voice.render(callEndedTwiml()));
        } catch { /* hang up instead */ }
        try { await phone.hangup(sid); } catch { /* already gone */ }
      });
      return;
    }
    if (!phone) return;
    if (cmd.type === "caller_twiml" && containsSay(cmd.twiml) && !cmd.fallback) {
      log("handoff.say_blocked", { attemptId: state?.attemptId || null });
      return;
    }
    const call = callRef;
    const sid = forcedSid || call?.callSid;
    if (!sid) return;
    const callerUpdate = cmd.type === "caller_twiml" && call && call.callSid === sid;
    if (callerUpdate) {
      // Twilio can drop the media stream before this HTTP call returns.
      rememberDepartingStream(call);
      call.handoffStreamIntent = cmd.bridge ? "bridge" : "hold";
      if (cmd.bridge) call.handoffBridging = true;
      else if (cmd.fallback) call.handoffKeepAlive = true;
    }
    const xml = voice.render(cmd.twiml);
    if (callerUpdate && cmd.bridge) callerBridgeXml = xml;
    return afterLeg(sid, async () => {
      try {
        await phone.update(sid, xml, callerUpdate ? { statusCallback: callerStatusUrl(), statusCallbackMethod: "POST" } : undefined);
        return true;
      } catch (err) {
        log("handoff.update_failed", { attemptId: state?.attemptId || null });
        if (callerUpdate && callRef === call) {
          // A definite rejection did not move the caller. Anything else may have
          // landed before the response was lost, even if the stream has not closed yet.
          if (call.streamClosed || !callerRedirectRejected(err)) return "ambiguous";
          call.handoffBridging = false;
          call.handoffKeepAlive = false;
          call.handoffStreamIntent = null;
        }
        return false;
      }
    });
  }

  function callerRedirectRejected(err) {
    const http = Number(err?.status ?? err?.statusCode ?? 0);
    return http >= 400 && http < 500 && http !== 408 && http !== 429;
  }

  function rememberDepartingStream(caller) {
    if (!caller || caller.closingStreamSid) return;
    const sid = typeof getStreamSid === "function" ? getStreamSid() : null;
    if (sid) caller.closingStreamSid = sid;
  }

  function callerStatusUrl(attemptId = state?.attemptId) {
    if (attemptId) callerStatusAttempts.add(attemptId);
    return `https://${publicDomain}/handoff/caller-status?attempt=${encodeURIComponent(attemptId || "")}`;
  }

  function ownerStatusUrl(attemptId) {
    return `https://${publicDomain}${OWNER_STATUS_PATH}?attempt=${encodeURIComponent(attemptId || "")}`;
  }

  async function restoreCallerStream(caller) {
    if (!caller) return;
    // The old stream's close is still in flight. Remember which stream it is
    // and leave the intentional-close flags set until that transcript arrives.
    rememberDepartingStream(caller);
    if (!phone || !caller.callSid || !publicDomain) return;
    const twiml = `<?xml version="1.0" encoding="UTF-8"?><Response><Redirect method="POST">https://${publicDomain}/twiml?handoff_return=1</Redirect></Response>`;
    await afterLeg(caller.callSid, async () => {
      try { await phone.update(caller.callSid, twiml); } catch { /* the caller already hung up */ }
    });
  }

  async function abandonUnbridgedCaller(ownerLeg, caller, callerMoved, attemptId) {
    // The conference ends when either leg leaves. Pull the caller back before
    // hanging up the owner, or their Dial ends with no TwiML left to run.
    const staleAttempt = attemptId && state?.attemptId && state.attemptId !== attemptId && state.callSid === caller?.callSid;
    if (caller && callerMoved && !staleAttempt) await restoreCallerStream(caller);
    // That owner is hearing why the call ended, and their line ends after it.
    if (ownerLeg && phone && !endedEarly.has(attemptId)) await afterLeg(ownerLeg, async () => {
      try { await phone.hangup(ownerLeg); } catch { /* already gone */ }
    });
  }

  function apply(commands) {
    for (const cmd of commands) {
      if (cmd.type === "caller_twiml" && cmd.fallback) {
        const attemptId = state?.attemptId;
        void applyTelephony(cmd).then((ok) => {
          if (ok && state?.attemptId === attemptId) step({ type: "caller_off_stream", now: Date.now() });
        });
        continue;
      }
      if (cmd.type === "caller_instruction") {
        try { modelInstruct(callRef?.callSid, cmd.content); }
        catch { holdCallerAfterSessionLoss(); }
        continue;
      }
      if (cmd.type === "commentary") {
        if (!callRef || state?.realtimeAlive === false || state?.callerOffStream) continue;
        try {
          modelSend(callRef.callSid, cmd.content);
        } catch {
          state = reduceHandoff(state, { type: "realtime_dead", now: Date.now() }).state;
          log("handoff.realtime_failed", { attemptId: state?.attemptId || null });
          if (cmd.line) {
            const attemptId = state?.attemptId;
            void applyTelephony({ type: "caller_twiml", fallback: true, twiml: fallbackSayTwiml(cmd.line, { holdUrl }) }).then((ok) => {
              if (ok && state?.attemptId === attemptId) step({ type: "caller_off_stream", now: Date.now() });
            });
          }
        }
        continue;
      }
      if (cmd.type === "consume_rule") {
        try { rules?.consume(cmd.ruleId); } catch { /* recorded after a successful bridge */ }
        continue;
      }
      void applyTelephony(cmd);
    }
    snapshot();
    try { onChange?.(); } catch { /* outcome reporting must not break the call */ }
  }

  function holdCallerAfterSessionLoss() {
    if (!state || state.callerOffStream) return;
    state = reduceHandoff(state, { type: "realtime_dead", now: Date.now() }).state;
    if (state.phase !== "screening") return;
    apply(step({ type: "caller_hold", now: Date.now() }).commands);
  }

  function inviteAssistant() {
    if (!assistant || invitedFor === state?.attemptId || state?.source !== "hybrid" || !callRef) return;
    invitedFor = state.attemptId;
    readyPlace = null;
    const place = arriving = assistant.bring(callRef, conferenceName(state.attemptId), conferenceStatusUrl(state)).catch(() => null);
    void place.then((seat) => { if (arriving === place) readyPlace = seat; });
  }

  function releaseAssistant() {
    void arriving?.then((seat) => seat?.leave());
    arriving = null;
    readyPlace = null;
  }

  function step(event) {
    if (!state) return { commands: [] };
    const before = state.phase;
    const result = reduceHandoff(state, event);
    state = result.state;
    notifyConnected();
    if (before === "bridging" && state.phase !== "bridging") pendingCallerBridge = null;
    if (["resumed", "failed"].includes(state.phase)) releaseAssistant();
    if ((state.phase === "resumed" || state.phase === "failed") && before !== state.phase) resumedAtMs = Date.now();
    return result;
  }

  const joinsMuted = () => state?.source === "hybrid" && Boolean(phone?.unmute);

  function ownerAnswered() {
    if (state.phase !== "ringing") return;
    log("handoff.owner_answered", { attemptId: state.attemptId });
    apply(step({ type: "owner_answered", now: Date.now() }).commands);
  }

  function inProgress() {
    return state && !["idle", "bridged", "resumed", "failed"].includes(state.phase);
  }

  let pendingAlert;
  function notifyOwner(attemptId) {
    if (!pendingAlert || state?.attemptId !== attemptId || (!inProgress() && state.phase !== "bridged")) return;
    const event = pendingAlert;
    pendingAlert = null;
    onOwnerDial(event);
  }

  async function dial(attemptId, screening) {
    pendingAlert = onOwnerDial && ownerAlert({
      to: ownerNumber, call: callRef, screening,
      source: state.source === "screened_caller" && !screening ? "agent" : state.source,
    });
    acceptedTwiml = "";
    transcribe = false;
    transcribeOffered = Boolean(canTranscribe(callRef));
    // The owner asked for a hybrid call, so it needs no brief and no key.
    const direct = state.source === "hybrid";
    const brief = direct ? "" : ownerBrief({ screening, evidence: state.rule?.evidence, label: state.rule?.label });
    voice.prepare(...(direct ? [] : [brief, pressKeyLine(transcribeOffered)]), ...(direct ? [CALL_ENDED_LINE] : []), [false, ...(transcribeOffered ? [true] : [])]
      .flatMap((withTranscript) => [ownerConnectingLine(withTranscript), callerBridgeLine(state.principalName, withTranscript)]));
    ownerTwiml = ownerScreenTwiml({
      brief,
      action: `https://${publicDomain}/handoff/owner-digit?attempt=${encodeURIComponent(attemptId)}`,
      timeout: 10,
      transcribe: transcribeOffered,
    });
    const from = typeof fromNumber === "function" ? fromNumber() : fromNumber;
    if (!phone || !ownerNumber || !from) {
      if (state?.attemptId === attemptId) apply(step({ type: "dial_failed", now: Date.now() }).commands);
      return;
    }
    try {
      const sid = await phone.dial({
        to: ownerNumber,
        from,
        // The recording may be ready only once they answer, so Twilio asks for the prompt then.
        ...(direct || voice.enabled ? { url: `https://${publicDomain}/handoff/owner-prompt?attempt=${encodeURIComponent(attemptId)}` } : { twiml: ownerTwiml }),
        // With no key to press, only this keeps the owner's voicemail out of the call.
        ...(direct ? { timeout: 22, machineDetection: "Enable", machineDetectionTimeout: 8 } : { timeout: 40 }),
        statusCallback: ownerStatusUrl(attemptId),
        statusCallbackMethod: "POST",
        statusCallbackEvent: onOwnerDial ? ["initiated", "answered", "completed"] : ["answered", "completed"],
      });
      // A queued SID enables cancellation. Only carrier initiation triggers an alert.
      if (state?.attemptId === attemptId && state?.phase === "bridged") {
        ownerSid = sid;
        log("handoff.owner_dialed", { attemptId });
        return;
      }
      if (endedEarly.has(attemptId)) return;   // they picked up already, and hear why it ended
      if (state?.attemptId !== attemptId || !inProgress()) {
        await afterLeg(sid, async () => {
          try { await phone.hangup(sid); } catch { /* caller already left, or a newer attempt replaced this one */ }
        });
        return;
      }
      ownerSid = sid;
      log("handoff.owner_dialed", { attemptId });
    } catch (error) {
      const http = Number(error?.status);
      const definite = http >= 400 && http < 500 && http !== 408 && http !== 429;
      log("handoff.owner_dial_failed", { attemptId, ambiguous: !definite });
      if (!definite) return;
      if (state?.attemptId === attemptId && state.phase === "ringing") {
        apply(step({ type: "dial_failed", now: Date.now() }).commands);
      }
    }
  }

  function checkReply(text) {
    if (!state.pendingAsk && !state.pendingDisclosure) return;
    const said = replySoFar.text + text.slice(replySoFar.from);
    if (askedToHold(said)) step({ type: "asked_to_hold", undisclosed: replySoFar.disclose && !hasDisclosed(said) });
  }

  function begin(call, { source, alreadySpoken = false, replyStarted = false, reply = "", disclose = false, ruleId = null, idempotencyKey = null, screening } = {}) {
    if (!enabled) return { status: "disabled" };
    if (!call?.callSid) return { status: "not_in_progress" };
    const retryable = state && (state.phase === "resumed" || state.phase === "failed");
    if (state?.callSid === call.callSid && state.phase !== "idle" && !retryable) return snapshot() || { status: "in_progress" };
    const attemptId = randomUUID();
    callerStatusAttempts.add(attemptId);
    callRef = call;
    resumedAtMs = 0;
    room = null;
    ownerSid = null;
    replySoFar = { text: reply, from: (call.agentText || "").length, at: 0, disclose };
    state = initialHandoffState({
      attemptId, callSid: call.callSid, principalName: call.hybrid ? call.ownerName || "the person I'm calling for" : principalName, source, ruleId,
      rule: call.handoffRule || null, realtimeAlive: true, holdUrl, timing,
    });
    apply(step({ type: "start", now: Date.now(), alreadySpoken, replyStarted, hybridOpening: call.hybridOpening }).commands);
    checkReply(call.agentText || "");
    if (idempotencyKey) idempotency.set(idempotencyKey, attemptId);
    void dial(attemptId, screening);
    return snapshot();
  }

  return {
    enabled: Boolean(enabled),
    holding() {
      return suppressInboundIdle(state?.phase);
    },
    resumedAt() {
      return resumedAtMs;
    },
    snapshot,
    begin,
    requestConnect({ call, callId, idempotencyKey } = {}) {
      if (!enabled) return { status: "disabled" };
      if (idempotencyKey && idempotency.has(idempotencyKey)) {
        const attemptId = idempotency.get(idempotencyKey);
        if (state?.attemptId === attemptId) return snapshot() || { status: "in_progress", attempt_id: attemptId };
      }
      const live = call || callRef;
      if (!live || live.callSid !== callId || live.direction !== "inbound" || live.ended || live.finished) {
        return { status: "not_in_progress" };
      }
      return begin(live, { source: "screened_caller", alreadySpoken: false, idempotencyKey });
    },
    onInboundStarted(call) {
      callRef = call;
      if (!enabled || !rules) return;
      const rule = rules.match(call.callerId);
      if (!rule) return;
      call.handoffRule = { id: rule.id, label: rule.label || "", evidence: rule.evidence || "" };
      schedule(() => {
        if (call.ended || call.finished) return;
        if (state?.callSid === call.callSid && state.phase !== "idle") return;
        begin(call, { source: "callback_rule", ruleId: rule.id, alreadySpoken: false });
      }, 1500);
    },
    onAgentText(call, text) {
      if (!enabled || (call?.direction !== "inbound" && !call?.hybrid)) return;
      if (!callRef || callRef.callSid === call.callSid) callRef = call;
      if (state?.callSid === call.callSid && inProgress()) {
        replySoFar.at = Date.now();
        checkReply(text);
        return;
      }
      // Screen-first rings only after the screened tool. A spoken connecting line must not dial.
      if (screenFirst || call.hybrid) return;
      // The cumulative transcript still contains the first connecting line after a miss.
      // Another try has to come through an explicit request, not that leftover sentence.
      if (state?.callSid === call.callSid) return;
      if (!handoffLineSpoken(text, principalName)) return;
      begin(call, { source: "screened_caller", alreadySpoken: true });
    },
    onCallerSessionLost() {
      if (!state || !inProgress()) return;
      apply(step({ type: "caller_media_lost", now: Date.now() }).commands);
    },
    tick(now, { lastAgentAudioAt = null, lastCallerAt = null } = {}) {
      if (!state || !inProgress()) return;
      const since = Math.max(lastAgentAudioAt || 0, lastCallerAt || 0, replySoFar.at, state.startedAt || now);
      apply(step({ type: "tick", now, quietForMs: now - since }).commands);
    },
    // The TwiML for the owner's leg after a key press on the private brief.
    onOwnerKey(digit, callSid) {
      const hangup = "<Response><Hangup/></Response>";
      // 1 joins with a transcript where one is possible, and 3 joins without one.
      // Where no transcript was offered, 3 is a stray key.
      // Another call may have taken the one transcript while this phone rang.
      const withTranscript = digit === "1" && transcribeOffered && canTranscribe(callRef);
      if (digit === "3" && transcribeOffered) digit = "1";
      // Twilio can repeat a request when it loses our response. Give the same answer.
      if (["bridging", "bridged"].includes(state?.phase) && digit === "1" && callSid && callSid === ownerSid && acceptedTwiml) return acceptedTwiml;
      if (!state || (state.phase !== "ringing" && state.phase !== "screening")) return hangup;
      if (callSid && !ownerSid) ownerSid = callSid;
      // The call is being hung up. Ask again, in case Twilio refuses.
      if (digit === "1" && callRef?.refuseOwner) digit = "";
      const attemptId = state.attemptId;
      log("handoff.owner_key", { attemptId, accepted: digit === "1", declined: digit === "2", transcribe: digit === "1" && withTranscript });
      if (digit === "2") {
        apply(step({ type: "owner_key", digit, now: Date.now() }).commands);
        return hangup;
      }
      // Quiet only if they will hear the call at once. Otherwise a spoken line fills the wait.
      const { commands } = step({ type: "owner_key", digit, transcribe: withTranscript, quiet: Boolean(readyPlace?.usable()), muted: joinsMuted(), now: Date.now() });
      if (digit !== "1") return ownerTwiml;
      transcribe = withTranscript;
      pendingCallerBridge = {
        attemptId, ownerLeg: ownerSid, caller: callRef,
        callerCmd: commands.find((cmd) => cmd.type === "caller_twiml"),
      };
      // This response is the owner's only move. A REST update as well could pull
      // them back out of the conference.
      acceptedTwiml = commands.find((cmd) => cmd.type === "owner_twiml").twiml;
      return acceptedTwiml;
    },
    // A hybrid call: the owner's phone was picked up. A person joins at once.
    async onOwnerPickup(params = {}) {
      const hangup = "<Response><Hangup/></Response>";
      const attemptId = state?.attemptId;
      log("handoff.owner_checked", { attemptId: attemptId || null, answeredBy: params.AnsweredBy || null });
      if (/^(machine|fax)/.test(params.AnsweredBy || "")) {
        log("handoff.owner_voicemail", { attemptId: state?.attemptId || null });
        apply(step({ type: "owner_voicemail", now: Date.now() }).commands);
        return hangup;
      }
      // The call is being hung up. If Twilio refuses that, the owner can still join.
      if (callRef?.hangingUp) await callRef.hangingUp;
      if (endedEarly.has(attemptId)) return params.AnsweredBy === "human" ? callEndedTwiml() : hangup;
      if (callRef?.refuseOwner || state?.attemptId !== attemptId) return hangup;
      ownerAnswered();   // this can come before Twilio's own "answered" callback
      promptedFor = attemptId;
      // Someone who picks up without speaking and a slow voicemail look the same to
      // Twilio ("unknown"), so only then is there a key to press.
      return this.onOwnerKey(params.AnsweredBy === "human" ? "1" : "", params.CallSid);
    },
    onOwnerConferenceJoin(params = {}, attemptId = "") {
      if (attemptId !== state?.attemptId || !["bridging", "bridged"].includes(state.phase)) return;
      if (params.StatusCallbackEvent === "participant-join" && params.ConferenceSid &&
          (params.CallSid === ownerSid || params.CallSid === state.callSid)) {
        room ??= { sid: params.ConferenceSid, legs: new Set(), muted: joinsMuted() };
        if (room.sid !== params.ConferenceSid) return;
        room.legs.add(params.CallSid);
        notifyConnected();
      }
      const pending = pendingCallerBridge;
      if (!pending || pending.attemptId !== attemptId) return;
      if (String(params.StatusCallbackEvent || "") !== "participant-join") return;
      if (!pending.ownerLeg || String(params.CallSid || "") !== pending.ownerLeg) return;
      if (state?.attemptId !== attemptId || state?.phase !== "bridging") return;
      pendingCallerBridge = null;
      step({ type: "owner_joined", now: Date.now() });
      log("handoff.owner_waiting", { attemptId });
      const { ownerLeg, caller, callerCmd } = pending;
      const joinedAt = Date.now();
      void (async () => {
        const waiting = () => state?.attemptId === attemptId && state.phase === "bridging";
        inviteAssistant();   // unless that happened when they picked up
        const place = arriving;
        let seat = await place;
        if (arriving === place) arriving = null;
        else seat = null;   // the attempt ended, and that released it
        if (untilPause && waiting()) await untilPause(caller, joinedAt);
        if (!waiting()) {
          seat?.leave();
          await abandonUnbridgedCaller(ownerLeg, caller, false, attemptId);
          return;
        }
        // From here the assistant speaks into the conference, so Twilio need not announce anyone.
        if (seat?.take(params.ConferenceSid)) {
          room.seat = seat;
          callerCmd.twiml = conferenceTwiml(conferenceName(attemptId));
        } else seat = null;
        const callerResult = callerCmd && caller ? await applyTelephony(callerCmd, caller.callSid) : false;
        const callerOk = callerResult === true;
        const callerMoved = callerOk || callerResult === "ambiguous";
        if (seat && (!callerOk || !waiting())) seat.leave({ callerMoved });
        if (!waiting()) {
          await abandonUnbridgedCaller(ownerLeg, caller, callerMoved, attemptId);
          return;
        }
        if (!callerOk) {
          await abandonUnbridgedCaller(ownerLeg, caller, callerMoved, attemptId);
          apply(step({ type: "bridge_failed", now: Date.now() }).commands);
          return;
        }
        if (callRef === caller) caller.handoffBridging = true;
        apply(step({ type: "bridge_ok", now: Date.now() }).commands);
        // In case Twilio never reports that they joined. Once it has, the introduction has its own limit.
        setTimeout(() => { if (state?.attemptId === attemptId && !room?.connected) unmuteOwner(); }, UNMUTE_LIMIT_MS).unref();
      })();
    },
    onCallerLeaving() {
      if (!state || !inProgress()) return;
      // Someone who was asked for a key may be a slow voicemail, so nothing is said to it.
      const askedForKey = state.phase === "screening" && promptedFor === state.attemptId;
      const { commands } = step({ type: "caller_left", now: Date.now() });
      if (!askedForKey && commands.some((cmd) => cmd.tell)) endEarly(state.attemptId);
      apply(commands);
    },
    onCallerStatus(params = {}, attemptId = "") {
      const callSid = String(params.CallSid || "");
      const sameCall = Boolean(callSid && (callSid === state?.callSid || callSid === callRef?.callSid));
      if (!sameCall || !callerStatusAttempts.has(attemptId)) return;
      const status = String(params.CallStatus || "");
      if (!/^(completed|busy|failed|no-answer|canceled)$/.test(status)) return;
      if (state && inProgress() && callSid === state.callSid) this.onCallerLeaving();
      // Twilio agreed to move them, but they were gone before they joined.
      else if (state?.source === "hybrid" && state.phase === "bridged" && callSid === state.callSid && !room?.connected) {
        endEarly(state.attemptId);
        state = { ...state, phase: "resumed", outcome: "ended_before_connected" };
        apply([{ type: "hangup_owner", tell: true }]);
      }
      onCallerCompleted?.({ callSid, status });
    },
    clear() {
      releaseAssistant();
      resumedAtMs = 0;
      state = null;
      ownerSid = null;
      callRef = null;
    },
    expectsLateCancel(attemptId) {
      return cancelLateLegs.has(attemptId);
    },
    onOwnerStatus(params = {}, attemptId = "") {
      if (attemptId && cancelLateLegs.has(attemptId)) {
        if (params.CallSid && phone) {
          afterLeg(params.CallSid, async () => {
            try { await phone.hangup(params.CallSid); } catch { /* already gone */ }
          });
        }
        return;
      }
      if (params.CallStatus === "initiated") {
        if (pendingAlert && attemptId && attemptId === state?.attemptId && params.To === ownerNumber &&
            /^CA[0-9a-f]{32}$/i.test(params.CallSid) && (!ownerSid || ownerSid === params.CallSid) &&
            (inProgress() || state.phase === "bridged")) {
          ownerSid = params.CallSid;
          notifyOwner(attemptId);
        }
        return;
      }
      if (!state || !inProgress()) return;
      if (attemptId && attemptId !== state.attemptId) return;
      const status = String(params.CallStatus || params.callStatus || "");
      if (params.CallSid && ownerSid && params.CallSid !== ownerSid) return;
      if (!attemptId && !ownerSid) return;
      if (params.CallSid && !ownerSid) ownerSid = params.CallSid;
      const now = Date.now();
      if (status === "answered" || status === "in-progress") {
        ownerAnswered();
        inviteAssistant();
        return;
      }
      if (/^(completed|busy|no-answer|failed|canceled)$/.test(status)) {
        apply(step({ type: "owner_ended", status, now }).commands);
      }
    },
    statusRequestValid(signature, params) {
      const url = `https://${publicDomain}${OWNER_STATUS_PATH}`;
      return typeof signature === "string" && twilio.validateRequest(authToken, signature, url, params || {});
    },
    async attach(fastify) {
      const hold = async (_req, reply) => {
        if (!holdUrl) return reply.code(404).send();
        return reply.type("text/xml").send(callerHoldTwiml(holdUrl));
      };
      fastify.post(CALLER_HOLD_PATH, hold);
      fastify.get(CALLER_HOLD_PATH, hold);
      fastify.post("/handoff/owner-prompt", async (req, reply) => {
        const attemptId = String(req.query?.attempt || "");
        const url = `https://${publicDomain}/handoff/owner-prompt?attempt=${encodeURIComponent(attemptId)}`;
        const signature = req.headers["x-twilio-signature"];
        if (typeof signature !== "string" || !twilio.validateRequest(authToken, signature, url, req.body || {})) {
          return reply.code(403).type("text/plain").send("Forbidden");
        }
        const waiting = attemptId && attemptId === state?.attemptId && inProgress();
        if (waiting && state.source === "hybrid") return reply.type("text/xml").send(voice.render(await this.onOwnerPickup(req.body || {})));
        if (endedEarly.has(attemptId) && req.body?.AnsweredBy === "human") {
          return reply.type("text/xml").send(voice.render(callEndedTwiml()));
        }
        return reply.type("text/xml").send(waiting ? voice.render(ownerTwiml) : "<Response><Hangup/></Response>");
      });
      fastify.post("/handoff/owner-digit", async (req, reply) => {
        const params = req.body && typeof req.body === "object" ? req.body : {};
        const attemptId = String(req.query?.attempt || "");
        const url = `https://${publicDomain}/handoff/owner-digit?attempt=${encodeURIComponent(attemptId)}`;
        const signature = req.headers["x-twilio-signature"];
        const valid = typeof signature === "string" && twilio.validateRequest(authToken, signature, url, params);
        if (!valid || !attemptId || attemptId !== state?.attemptId) return reply.code(403).type("text/plain").send("Forbidden");
        if (params.CallSid && ownerSid && params.CallSid !== ownerSid) return reply.code(403).type("text/plain").send("Forbidden");
        return reply.type("text/xml").send(voice.render(this.onOwnerKey(String(params.Digits || ""), params.CallSid)));
      });
      fastify.post("/handoff/conference", async (req, reply) => {
        const params = req.body && typeof req.body === "object" ? req.body : {};
        const attemptId = String(req.query?.attempt || "");
        const url = `https://${publicDomain}/handoff/conference?attempt=${encodeURIComponent(attemptId)}`;
        const signature = req.headers["x-twilio-signature"];
        const valid = typeof signature === "string" && twilio.validateRequest(authToken, signature, url, params);
        if (!valid || !attemptId || attemptId !== state?.attemptId) return reply.code(403).type("text/plain").send("Forbidden");
        this.onOwnerConferenceJoin(params, attemptId);
        assistant?.event(params);
        return reply.code(204).send();
      });
      fastify.post(OWNER_STATUS_PATH, async (req, reply) => {
        const params = req.body && typeof req.body === "object" ? req.body : {};
        const attemptId = String(req.query?.attempt || "");
        const url = ownerStatusUrl(attemptId);
        const signature = req.headers["x-twilio-signature"];
        const valid = typeof signature === "string" && twilio.validateRequest(authToken, signature, url, params);
        if (!valid || !attemptId || (attemptId !== state?.attemptId && !this.expectsLateCancel(attemptId))) {
          log("handoff.status_rejected", {});
          return reply.code(403).type("text/plain").send("Forbidden");
        }
        this.onOwnerStatus(params, attemptId);
        return reply.code(204).send();
      });
      fastify.post("/handoff/caller-status", async (req, reply) => {
        const params = req.body && typeof req.body === "object" ? req.body : {};
        const attemptId = String(req.query?.attempt || "");
        const url = `https://${publicDomain}/handoff/caller-status?attempt=${encodeURIComponent(attemptId)}`;
        const signature = req.headers["x-twilio-signature"];
        const valid = typeof signature === "string" && twilio.validateRequest(authToken, signature, url, params);
        const callSid = String(params.CallSid || "");
        const sameCall = Boolean(callSid && (callSid === state?.callSid || callSid === callRef?.callSid));
        if (!valid || !sameCall || !callerStatusAttempts.has(attemptId)) {
          return reply.code(403).type("text/plain").send("Forbidden");
        }
        this.onCallerStatus(params, attemptId);
        return reply.code(204).send();
      });
    },
  };
}
