// Applies handoff decisions to Twilio. Caller-facing speech is realtime
// commentary. A caller TwiML update that contains <Say> is sent only when the
// command is marked fallback: the realtime session is dead, or the join line
// never played.
import websocket from "@fastify/websocket";
import twilio from "twilio";
import { randomUUID } from "node:crypto";
import {
  CALLER_HOLD_PATH, JOIN_MARK, callerHoldTwiml, callerMuted, containsSay, fallbackSayTwiml,
  handoffLineSpoken, handoffSnapshot, initialHandoffState, ownerScreenFallbackTwiml, ownerStreamTwiml, reduceHandoff,
  suppressInboundIdle,
} from "./handoff.mjs";
import { INTRO_DONE, PRESS_ONE, privateBriefingInstruction } from "./handoff-brief.mjs";
import { isSpeech } from "./audio.mjs";
import { openPrivateBriefing } from "./handoff-briefing-session.mjs";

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
  sendPlaybackMark = () => false,
  getTranscript = () => [],
  getStreamSid = () => null,
  openBriefing = null,
  openaiKey = "",
  model = "",
  voice = "marin",
  onCallerCompleted = null,
  onOwnerDial,
  onConnected = null,
  onChange = null,
  screenFirst = false,
  timing = {},
} = {}) {
  const phone = telephony || (enabled && accountSid ? defaultTelephony({ accountSid, apiKey, apiSecret }) : null);
  const holdUrl = publicDomain ? `https://${publicDomain}${CALLER_HOLD_PATH}` : "";
  let state = null;
  let ownerSid = null;
  let room;
  function notifyConnected() {
    if (!room || room.connected || state?.phase !== "bridged" || !ownerSid ||
        !room.legs.has(ownerSid) || !room.legs.has(state.callSid)) return;
    room.connected = true;
    onConnected?.(callRef, ownerSid);
  }
  let ownerSocket = null;
  let streamSid = null;
  let callRef = null;
  let bridgeToken = 0;
  let briefingSession = null;
  let resumedAtMs = 0;
  let introFloor = 0;
  let introDraining = false;
  let pendingIntro = null;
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

  function mediaUrl(attemptId) {
    return `wss://${publicDomain}/handoff/owner-media/${attemptId}`;
  }

  function sendOwnerMark(name, generation) {
    if (!ownerSocket || ownerSocket.readyState !== 1 || !streamSid) return false;
    const wireName = name === JOIN_MARK && state?.attemptId
      ? `${name}:${state.attemptId}${generation ? `:${generation}` : ""}`
      : name;
    try {
      ownerSocket.send(JSON.stringify({ event: "mark", streamSid, mark: { name: wireName } }));
      return true;
    } catch {
      return false;
    }
  }

  function closeBriefing() {
    briefingSession?.close();
    briefingSession = null;
  }

  function playToOwner(payload) {
    if (!ownerSocket || ownerSocket.readyState !== 1 || !streamSid || typeof payload !== "string") return;
    try {
      ownerSocket.send(JSON.stringify({ event: "media", streamSid, media: { payload } }));
    } catch { /* the owner leg already hung up */ }
  }

  function startPrivateBriefing() {
    closeBriefing();
    const instruction = privateBriefingInstruction(principalName, callRef?.handoffRule || state?.rule, getTranscript() || [], callRef?.direction);
    const open = openBriefing || ((handlers) => openPrivateBriefing({ apiKey: openaiKey, model, voice, ...handlers }));
    const session = open({
      instruction,
      onAudio: (delta) => {
        playToOwner(delta);
        // Silence is streamed continuously. Only loud briefing audio arms the press-1 mark.
        if (state?.phase === "screening" && isSpeech(delta)) {
          step({ type: "agent_audio", now: Date.now(), source: "briefing" });
        }
      },
      onTranscript: (text) => {
        if (state?.phase === "screening" && String(text || "").toLowerCase().includes(PRESS_ONE.toLowerCase())) {
          apply(step({ type: "briefing_line", now: Date.now() }).commands);
        }
      },
      onFailure: () => {
        if (!state || state.phase !== "screening" || state.briefingHeard || state.fallbackScreen) return;
        const session = briefingSession;
        briefingSession = null;
        const holdCaller = state.realtimeAlive === false || state.callerOffStream;
        apply(step({ type: "screen_fallback", holdCaller, now: Date.now() }).commands);
        try { session?.close(); } catch { /* already closed */ }
      },
    });
    if (!state || state.fallbackScreen || state.phase !== "screening") {
      try { session?.close(); } catch { /* the briefing already failed */ }
      return;
    }
    briefingSession = session;
  }

  function sendAudio(payload) {
    if (state?.privateBriefing && state.phase === "screening") return;
    if (!ownerSocket || ownerSocket.readyState !== 1 || !streamSid || typeof payload !== "string") return;
    if (state?.phase !== "screening" && state?.phase !== "introducing") return;
    try {
      ownerSocket.send(JSON.stringify({ event: "media", streamSid, media: { payload } }));
    } catch { /* the owner leg already hung up */ }
  }

  async function applyTelephony(cmd, forcedSid) {
    if (cmd.type === "hangup_owner") {
      const sid = forcedSid || ownerSid;
      if (!sid) {
        if (state?.attemptId) cancelLateLegs.add(state.attemptId);
        return;
      }
      if (!phone) return;
      await afterLeg(sid, async () => {
        try { await phone.hangup(sid); } catch { /* already gone */ }
      });
      return;
    }
    if (!phone) return;
    if ((cmd.type === "caller_twiml" || cmd.type === "owner_twiml") && containsSay(cmd.twiml) && !cmd.fallback) {
      log("handoff.say_blocked", { attemptId: state?.attemptId || null });
      return;
    }
    const call = callRef;
    const sid = forcedSid || (cmd.type === "owner_twiml" ? ownerSid : call?.callSid);
    if (!sid) return;
    const callerUpdate = cmd.type === "caller_twiml" && call && call.callSid === sid;
    if (callerUpdate) {
      // Twilio can drop the media stream before this HTTP call returns.
      rememberDepartingStream(call);
      call.handoffStreamIntent = cmd.bridge ? "bridge" : "hold";
      if (cmd.bridge) call.handoffBridging = true;
      else if (cmd.fallback) call.handoffKeepAlive = true;
    }
    return afterLeg(sid, async () => {
      try {
        await phone.update(sid, cmd.twiml, callerUpdate ? { statusCallback: callerStatusUrl(), statusCallbackMethod: "POST" } : undefined);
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
    if (ownerLeg && phone) await afterLeg(ownerLeg, async () => {
      try { await phone.hangup(ownerLeg); } catch { /* already gone */ }
    });
  }

  async function commitBridge(commands) {
    const token = ++bridgeToken;
    const attemptId = state?.attemptId;
    const ownerLeg = ownerSid;
    const caller = callRef;
    const ownerCmd = commands.find((cmd) => cmd.type === "owner_twiml");
    const callerCmd = commands.find((cmd) => cmd.type === "caller_twiml");
    const still = () => token === bridgeToken && state?.attemptId === attemptId && state?.phase === "bridging";
    const failThisAttempt = () => {
      if (state?.attemptId === attemptId && state?.phase === "bridging") {
        apply(step({ type: "bridge_failed", now: Date.now() }).commands);
      }
    };
    if (!phone || !ownerLeg || !caller?.callSid || !ownerCmd || !callerCmd) {
      failThisAttempt();
      return;
    }
    const ownerOk = await applyTelephony(ownerCmd, ownerLeg);
    if (!ownerOk || !still()) {
      if (ownerOk) await afterLeg(ownerLeg, async () => {
        try { await phone.hangup(ownerLeg); } catch { /* already gone */ }
      });
      failThisAttempt();
      return;
    }
    const callerResult = await applyTelephony(callerCmd, caller.callSid);
    const callerOk = callerResult === true;
    if (!callerOk || !still()) {
      await abandonUnbridgedCaller(ownerLeg, caller, callerOk || callerResult === "ambiguous", attemptId);
      failThisAttempt();
      return;
    }
    if (callRef === caller) caller.handoffBridging = true;
    if (still()) apply(step({ type: "bridge_ok", now: Date.now() }).commands);
  }

  function apply(commands) {
    // Ask for the introduction only after the previous utterance has gone quiet,
    // so its own words are not drained away.
    if (introDraining && state?.phase === "introducing") {
      const held = commands.filter((cmd) => cmd.type === "commentary");
      if (held.length) pendingIntro = held;
      commands = commands.filter((cmd) => cmd.type !== "commentary");
    }
    const bridge = commands.filter((cmd) => cmd.bridge);
    for (const cmd of commands) {
      if (cmd.bridge) continue;
      if (cmd.type === "caller_twiml" && cmd.fallback && !cmd.bridge) {
        const attemptId = state?.attemptId;
        void applyTelephony(cmd).then((ok) => {
          if (ok && state?.attemptId === attemptId) step({ type: "caller_off_stream", now: Date.now() });
        });
        continue;
      }
      if (cmd.type === "private_briefing") {
        startPrivateBriefing();
        continue;
      }
      if (cmd.type === "caller_instruction") {
        try { modelInstruct(callRef?.callSid, cmd.content); }
        catch { holdCallerAfterSessionLoss(); }
        continue;
      }
      if (cmd.type === "commentary") {
        if (!callRef || state?.realtimeAlive === false || state?.callerOffStream) continue;
        if (cmd.private) continue;
        try {
          modelSend(callRef.callSid, cmd.content);
        } catch {
          state = reduceHandoff(state, { type: "realtime_dead", now: Date.now() }).state;
          log("handoff.realtime_failed", { attemptId: state?.attemptId || null });
          // A private line is never read to the caller. Screening switches to the owner's press-1 prompt.
          if (state?.phase === "screening" && !state.briefingHeard && !state.fallbackScreen) {
            apply(step({ type: "screen_fallback", holdCaller: true, now: Date.now() }).commands);
            continue;
          }
          if (cmd.line && cmd.audience !== "owner") {
            const attemptId = state?.attemptId;
            void applyTelephony({ type: "caller_twiml", fallback: true, twiml: fallbackSayTwiml(cmd.line, { holdUrl }) }).then((ok) => {
              if (ok && state?.attemptId === attemptId) step({ type: "caller_off_stream", now: Date.now() });
            });
          }
        }
        continue;
      }
      if (cmd.type === "owner_screen_fallback") {
        const action = `https://${publicDomain}/handoff/owner-digit?attempt=${encodeURIComponent(state?.attemptId || "")}`;
        void applyTelephony({ type: "owner_twiml", fallback: true, twiml: ownerScreenFallbackTwiml(action) });
        continue;
      }
      if (cmd.type === "send_mark") {
        const callerMark = cmd.generation ? `${cmd.name}#${cmd.generation}` : cmd.name;
        const sent = cmd.target === "owner" ? sendOwnerMark(cmd.name, cmd.generation) : sendPlaybackMark(callerMark) !== false;
        if (!sent) log("handoff.mark_unavailable", { attemptId: state?.attemptId || null });
        continue;
      }
      if (cmd.type === "consume_rule") {
        try { rules?.consume(cmd.ruleId); } catch { /* recorded after a successful bridge */ }
        continue;
      }
      void applyTelephony(cmd);
    }
    if (bridge.length) void commitBridge(bridge);
    snapshot();
    try { onChange?.(); } catch { /* outcome reporting must not break the call */ }
  }

  function holdCallerAfterSessionLoss() {
    if (!state || state.callerOffStream) return;
    state = reduceHandoff(state, { type: "realtime_dead", now: Date.now() }).state;
    if (state.phase !== "screening" || state.briefingHeard) return;
    if (!state.fallbackScreen && !briefingSession) {
      apply(step({ type: "screen_fallback", holdCaller: true, now: Date.now() }).commands);
      return;
    }
    apply(step({ type: "caller_hold", now: Date.now() }).commands);
  }

  function step(event) {
    if (!state) return { commands: [] };
    const before = state.phase;
    const result = reduceHandoff(state, event);
    state = result.state;
    notifyConnected();
    if (before === "bridging" && state.phase !== "bridging") {
      bridgeToken += 1;
      pendingCallerBridge = null;
    }
    if ((state.phase === "resumed" || state.phase === "failed") && before !== state.phase) resumedAtMs = Date.now();
    if (state.phase === "introducing" && before !== "introducing") {
      const audioAt = state.lastAgentAudioAt;
      const quietFor = audioAt == null ? Infinity : Date.now() - audioAt;
      // Only drain when speech is still in flight. Hold the introduction until that ends.
      introDraining = quietFor < (state.timing?.markQuietMs ?? 400);
      introFloor = (callRef?.agentText || "").length;
    } else if (state.phase !== "introducing") {
      introDraining = false;
      pendingIntro = null;
    }
    if (state.briefingHeard || state.phase !== "screening") closeBriefing();
    return result;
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
    pendingAlert = onOwnerDial && {
      to: ownerNumber, callerId: callRef?.callerId,
      source: state.source === "screened_caller" && !screening ? "agent" : state.source,
      label: callRef?.hybrid ? callRef.job?.business_name : screening?.name,
      reason: screening?.omitSmsReason ? undefined : screening?.reason,
      organization: state.source === "callback_rule" ? callRef?.callback?.businessName : screening?.organization,
    };
    const from = typeof fromNumber === "function" ? fromNumber() : fromNumber;
    if (!phone || !ownerNumber || !from) {
      if (state?.attemptId === attemptId) apply(step({ type: "dial_failed", now: Date.now() }).commands);
      return;
    }
    try {
      const sid = await phone.dial({
        to: ownerNumber,
        from,
        twiml: ownerStreamTwiml({ streamUrl: mediaUrl(attemptId), attemptId }),
        timeout: 40,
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

  function begin(call, { source, alreadySpoken = false, ruleId = null, idempotencyKey = null, screening } = {}) {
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
    streamSid = null;
    state = initialHandoffState({
      attemptId, callSid: call.callSid, principalName: call.hybrid && call.anonymous ? "the person I'm calling for" : principalName, source, ruleId,
      rule: call.handoffRule || null, realtimeAlive: true, holdUrl, timing,
    });
    apply(step({ type: "start", now: Date.now(), alreadySpoken, hybridOpening: call.hybridOpening }).commands);
    if (idempotencyKey) idempotency.set(idempotencyKey, attemptId);
    void dial(attemptId, screening);
    return snapshot();
  }

  return {
    enabled: Boolean(enabled),
    holding() {
      return suppressInboundIdle(state?.phase);
    },
    mutesCaller() {
      return callerMuted(state);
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
      if (state?.callSid === call.callSid && state.phase === "screening") {
        // The caller's own session can mention the press-1 line. Only the private briefing counts.
        if (!state.privateBriefing && String(text || "").toLowerCase().includes(PRESS_ONE.toLowerCase())) {
          apply(step({ type: "briefing_line", now: Date.now() }).commands);
        }
        return;
      }
      if (state?.callSid === call.callSid && state.phase === "introducing") {
        if (introDraining) return;
        const fresh = String(text || "").slice(introFloor);
        if (fresh.toLowerCase().includes(INTRO_DONE.toLowerCase())) apply(step({ type: "join_line", now: Date.now() }).commands);
        return;
      }
      if (state?.callSid === call.callSid && inProgress()) return;
      // Screen-first rings only after the screened tool. A spoken connecting line must not dial.
      if (screenFirst || call.hybrid) return;
      // The cumulative transcript still contains the first connecting line after a miss.
      // Another try has to come through an explicit request, not that leftover sentence.
      if (state?.callSid === call.callSid) return;
      if (!handoffLineSpoken(text, principalName)) return;
      begin(call, { source: "screened_caller", alreadySpoken: true });
    },
    onPlaybackAck(name) {
      if (!state || state.phase !== "introducing") return;
      const versioned = /^(.+)#(\d+)$/.exec(String(name));
      apply(step({
        type: "playback_ack",
        name: versioned ? versioned[1] : name,
        generation: versioned ? Number(versioned[2]) : undefined,
        source: "caller",
        now: Date.now(),
      }).commands);
    },
    onCallerSessionLost() {
      if (!state || !inProgress()) return;
      const keepBriefing = Boolean(briefingSession) && state.phase === "screening" && !state.briefingHeard;
      apply(step({ type: "caller_media_lost", keepBriefing, now: Date.now() }).commands);
    },
    onOutputAudio(delta, now, { speech = false } = {}) {
      if (!state) return;
      const duringPrivateBriefing = state.phase === "screening" && state.privateBriefing && !state.briefingHeard;
      if (speech && duringPrivateBriefing) {
        step({ type: "agent_audio", now, source: "caller" });
      } else if (speech && state.phase === "introducing" && introDraining) {
        step({ type: "agent_audio", now, source: "carryover" });
      } else if (speech) {
        step({ type: "agent_audio", now, source: "caller" });
      }
      if (typeof delta === "string") sendAudio(delta);
    },
    tick(now, { lastAgentAudioAt = null, lastCallerAt = null } = {}) {
      if (!state || !inProgress()) return;
      if (state.phase === "introducing" && introDraining) {
        const audioAt = state.lastAgentAudioAt;
        const quiet = audioAt == null ? now - (state.introPromptedAt || now) : now - audioAt;
        if (quiet >= (state.timing?.markQuietMs ?? 400)) {
          introDraining = false;
          introFloor = (callRef?.agentText || "").length;
          step({ type: "intro_open", now });
          if (pendingIntro) {
            const held = pendingIntro;
            pendingIntro = null;
            apply(held);
          }
        }
      }
      const since = Math.max(lastAgentAudioAt || 0, lastCallerAt || 0, state.startedAt || now);
      apply(step({ type: "tick", now, quietForMs: now - since }).commands);
    },
    acceptFromGather() {
      if (!state || state.phase !== "screening") return null;
      const attemptId = state.attemptId;
      const ownerLeg = ownerSid;
      const caller = callRef;
      const result = step({ type: "gather_accept", now: Date.now() });
      const owner = result.commands.find((cmd) => cmd.type === "owner_twiml");
      const callerCmd = result.commands.find((cmd) => cmd.type === "caller_twiml");
      // One owner transition: the Gather action response. The REST update would
      // redirect that leg a second time and can pull them back out of the conference.
      pendingCallerBridge = { attemptId, ownerLeg, caller, callerCmd };
      return owner?.twiml || null;
    },
    onOwnerConferenceJoin(params = {}, attemptId = "") {
      if (attemptId !== state?.attemptId || !["bridging", "bridged"].includes(state.phase)) return;
      if (params.StatusCallbackEvent === "participant-join" && params.ConferenceSid &&
          (params.CallSid === ownerSid || params.CallSid === state.callSid)) {
        room ??= { sid: params.ConferenceSid, legs: new Set() };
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
      const { ownerLeg, caller, callerCmd } = pending;
      void (async () => {
        const callerResult = callerCmd && caller ? await applyTelephony(callerCmd, caller.callSid) : false;
        const callerOk = callerResult === true;
        const callerMoved = callerOk || callerResult === "ambiguous";
        if (state?.attemptId !== attemptId || state?.phase !== "bridging") {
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
      })();
    },
    onCallerLeaving() {
      if (!state || !inProgress()) return;
      apply(step({ type: "caller_left", now: Date.now() }).commands);
    },
    onCallerStatus(params = {}, attemptId = "") {
      const callSid = String(params.CallSid || "");
      const sameCall = Boolean(callSid && (callSid === state?.callSid || callSid === callRef?.callSid));
      if (!sameCall || !callerStatusAttempts.has(attemptId)) return;
      const status = String(params.CallStatus || "");
      if (!/^(completed|busy|failed|no-answer|canceled)$/.test(status)) return;
      if (state && inProgress() && callSid === state.callSid) this.onCallerLeaving();
      onCallerCompleted?.({ callSid, status });
    },
    clear() {
      closeBriefing();
      resumedAtMs = 0;
      state = null;
      ownerSid = null;
      streamSid = null;
      ownerSocket = null;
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
      // Answered is not screening. The press-1 line waits until the owner stream
      // starts, so its audio is not discarded before streamSid exists.
      if (status === "answered" || status === "in-progress") {
        apply(step({ type: "owner_picked_up", now }).commands);
        return;
      }
      if (/^(completed|busy|no-answer|failed|canceled)$/.test(status)) {
        apply(step({ type: "owner_ended", status, now }).commands);
      }
    },
    onOwnerSocket(attemptId, socket) {
      if (!state || attemptId !== state.attemptId || !inProgress()) {
        try { socket.close(); } catch { /* ignore */ }
        return;
      }
      ownerSocket = socket;
      socket.on("message", (data) => {
        if (ownerSocket !== socket || state?.attemptId !== attemptId || !inProgress()) return;
        let msg;
        try { msg = JSON.parse(data.toString()); } catch { return; }
        if (msg.event === "start") {
          const callSid = msg.start?.callSid;
          if (callSid && ownerSid && callSid !== ownerSid) {
            try { socket.close(); } catch { /* ignore */ }
            if (ownerSocket === socket) ownerSocket = null;
            return;
          }
          if (callSid && !ownerSid) ownerSid = callSid;
          streamSid = msg.start?.streamSid || msg.streamSid || streamSid;
          apply(step({ type: "owner_answered", now: Date.now() }).commands);
        } else if (msg.event === "mark" && msg.mark?.name) {
          let name = msg.mark.name;
          let generation;
          const versioned = state?.attemptId && new RegExp(`^${JOIN_MARK}:${state.attemptId}:(\\d+)$`).exec(String(name));
          if (versioned) {
            name = JOIN_MARK;
            generation = Number(versioned[1]);
          } else if (String(name).startsWith(`${JOIN_MARK}:`)) return;
          apply(step({ type: "playback_ack", name, generation, source: "owner", now: Date.now() }).commands);
        } else if (msg.event === "dtmf") {
          apply(step({ type: "dtmf", digit: msg.dtmf?.digit, now: Date.now() }).commands);
        }
      });
      socket.on("close", () => {
        if (ownerSocket === socket) ownerSocket = null;
      });
    },
    ownerSocketRequestValid(signature, attemptId) {
      if (!authToken || typeof signature !== "string" || !attemptId) return false;
      const path = `/handoff/owner-media/${attemptId}`;
      const urls = [`wss://${publicDomain}${path}`, `https://${publicDomain}${path}`];
      return urls.some((url) => twilio.validateRequest(authToken, signature, url, {}));
    },
    statusRequestValid(signature, params) {
      const url = `https://${publicDomain}${OWNER_STATUS_PATH}`;
      return typeof signature === "string" && twilio.validateRequest(authToken, signature, url, params || {});
    },
    async attach(fastify) {
      if (!fastify.hasDecorator("websocketServer")) await fastify.register(websocket);
      fastify.get("/handoff/owner-media/:attemptId", { websocket: true }, (socket, req) => {
        const attemptId = String(req.params.attemptId || "");
        const signature = req.headers["x-twilio-signature"];
        if (!this.ownerSocketRequestValid(signature, attemptId)) {
          log("handoff.stream_rejected", {});
          try { socket.close(); } catch { /* ignore */ }
          return;
        }
        this.onOwnerSocket(attemptId, socket);
      });
      const hold = async (_req, reply) => {
        if (!holdUrl) return reply.code(404).send();
        return reply.type("text/xml").send(callerHoldTwiml(holdUrl));
      };
      fastify.post(CALLER_HOLD_PATH, hold);
      fastify.get(CALLER_HOLD_PATH, hold);
      fastify.post("/handoff/owner-digit", async (req, reply) => {
        const params = req.body && typeof req.body === "object" ? req.body : {};
        const attemptId = String(req.query?.attempt || "");
        const url = `https://${publicDomain}/handoff/owner-digit?attempt=${encodeURIComponent(attemptId)}`;
        const signature = req.headers["x-twilio-signature"];
        const valid = typeof signature === "string" && twilio.validateRequest(authToken, signature, url, params);
        if (!valid || !attemptId || attemptId !== state?.attemptId) return reply.code(403).type("text/plain").send("Forbidden");
        if (params.CallSid && ownerSid && params.CallSid !== ownerSid) return reply.code(403).type("text/plain").send("Forbidden");
        if (params.Digits === "2" && state.source === "hybrid" && state.phase === "screening") {
          apply(step({ type: "dtmf", digit: "2", now: Date.now() }).commands);
          return reply.type("text/xml").send("<Response><Hangup/></Response>");
        }
        if (String(params.Digits || "") === "1") {
          const twiml = this.acceptFromGather();
          if (twiml) return reply.type("text/xml").send(twiml);
        }
        return reply.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?><Response><Pause length="30"/></Response>`);
      });
      fastify.post("/handoff/conference", async (req, reply) => {
        const params = req.body && typeof req.body === "object" ? req.body : {};
        const attemptId = String(req.query?.attempt || "");
        const url = `https://${publicDomain}/handoff/conference?attempt=${encodeURIComponent(attemptId)}`;
        const signature = req.headers["x-twilio-signature"];
        const valid = typeof signature === "string" && twilio.validateRequest(authToken, signature, url, params);
        if (!valid || !attemptId || attemptId !== state?.attemptId) return reply.code(403).type("text/plain").send("Forbidden");
        this.onOwnerConferenceJoin(params, attemptId);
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
