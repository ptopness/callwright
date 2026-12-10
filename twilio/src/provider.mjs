// GPT-Live + Twilio provider (issue #2 spike), shaped like the provider
// interface in providers/README.md so Phase 2 can lift it into the main server:
//
//   placeCall({ job, lang, dialTo })  -> { call_id }         (README method 4)
//   getOutcome(callId)                -> outcome record        (README method 5)
//   plus what Retell doesn't need:   inbound message-taking, inbound SMS (sms.mjs)
//
// verifyKey / resolveFromNumber live in verify.mjs; ensureGenericAgent is a
// no-op here (GPT-Live has no server-side agent; config is sent per session).
//
// One active Callwright call at a time.
import path from "node:path";
import {
  TAC, TACConfig, TACServer, VoiceChannel, GPTLiveProviderConfig, GPTLiveProvider,
  TWILIO_AUDIO_FORMAT_FOR_GPT_LIVE, defineTool,
} from "twilio-agent-connect";
import { buildBrief, speakReminder } from "./brief.mjs";
import { analyzeCall, analyzeInbound } from "./analyze.mjs";
import {
  inboundInstructions, inboundGreetingInstruction, callerIdInstruction,
  callbackContextInstruction, callbackGreetingInstruction,
} from "./inbound.mjs";
import { createHangupWatcher } from "./hangup.mjs";
import { isSpeech } from "./audio.mjs";
import { notifyIntentFromJob } from "./outbound-sms.mjs";
import { applyServedNumbers } from "./sms-allowlist.mjs";
import { saveCall, getCall, findRecentOutboundTo, sameNumber, RESULTS_DIR } from "./store.mjs";
import { createAgentRecorder, saveAgentAudio, saveBothSides, shouldRecordOtherSide } from "./agentaudio.mjs";
import { allowedNumbers } from "./guard.mjs";
import { countTalkOver } from "./overlap.mjs";
import { createAudioTalkOver } from "./talkover-audio.mjs";
import { CAPABILITIES } from "./config.mjs";
import { withDefaultCallback } from "./callback.mjs";
import { resolveCallerId } from "./caller-id.mjs";
import { scoreGoals, unresolvedGoalItems } from "./goals.mjs";
import {
  endReason, outboundHelloDue, OUTBOUND_HELLO, inboundSilenceStep, INBOUND_CHECK_IN, INBOUND_SILENT_GOODBYE,
  DEFAULT_LIMITS,
} from "./endrules.mjs";
import { classifyAmd, voicemailInstruction, menuInstruction } from "./amd.mjs";
import { KEYPAD_TEST_NUMBER, findMenuDigit, findPromptDigit, phoneKeypadRoute, queuedKeypadTones } from "./phone-menu.mjs";
import { disclosureNudgeDue, DISCLOSURE_NUDGE } from "./disclosure.mjs";
import { createHandoffController } from "./handoff-controller.mjs";
import { handoffIdleAnchor, shouldAnchorActivity } from "./handoff.mjs";
import { createHandoffRules } from "./handoff-rules.mjs";

const HANGUP_DELAY_MS = Number(process.env.CALLWRIGHT_HANGUP_DELAY_MS || 2500);
// 3 s: on test calls the callee hung up ~3 s after the last "bye"; 5 s was too slow.
const HANGUP_SILENCE_MS = Number(process.env.CALLWRIGHT_HANGUP_SILENCE_MS || 3000);
const SEGMENT_GAP_MS = Number(process.env.CALLWRIGHT_SEGMENT_GAP_MS || 700);
// Inbound: end if neither side has spoken for this long (caller left or line went quiet).
const INBOUND_IDLE_MS = Number(process.env.CALLWRIGHT_INBOUND_IDLE_MS || 20000);
// Hard cap for any call (outbound also has Twilio's timeLimit).
const MAX_CALL_MS = Number(process.env.CALLWRIGHT_MAX_CALL_MS || 600000);
// Voicemail: after the agent's message, hang up once it's been quiet this long.
const VOICEMAIL_DONE_SILENCE_MS = Number(process.env.CALLWRIGHT_VOICEMAIL_DONE_SILENCE_MS || 3000);
const VOICEMAIL_MAX_MS = 60000;
// Outbound dead air after answer: "Hello?" after the first, hang up at the second if they never spoke.
const OUTBOUND_HELLO_MS = Number(process.env.CALLWRIGHT_OUTBOUND_HELLO_MS || 4000);
const OUTBOUND_SILENT_MS = Number(process.env.CALLWRIGHT_OUTBOUND_SILENT_MS || 20000);
const KEYPAD_TEST_MAX_MS = 55000;
const KEYPAD_TEST_READBACK_MS = 12000;
// Save the agent's own audio (never the other party's) to results/audio/<callSid>.wav.
const RECORD_AGENT_AUDIO = process.env.CALLWRIGHT_RECORD_AGENT_AUDIO === "1";
// Owner test calls only: also record the other side when it's a number in CALLWRIGHT_ALLOWED_NUMBERS.
const RECORD_OWNER_CALLS = process.env.CALLWRIGHT_RECORD_OWNER_CALLS === "1";
// Inbound: pause this long after the media session starts before greeting.
const INBOUND_GREET_DELAY_MS = Number(process.env.CALLWRIGHT_INBOUND_GREET_DELAY_MS ?? 1000);
const GREETING_MARK = "greeting";
// Caller loudness that counts as speech for the audio talk-over measure (phone lines are noisier
// than the agent's clean audio). Each record logs the caller's loudness spread to tune this.
const CALLER_SPEECH_RMS = Number(process.env.CALLWRIGHT_CALLER_SPEECH_RMS || 500);

// onCallFinished(record): runs once per call after its record is saved (e.g. the webhook push).
export async function createGptLiveProvider(config, { log = console.log, onCallFinished = null } = {}) {
  // ---- per-call state (one live call at a time) ------------------------
  let active = null;
  let liveProvider = null;   // the GPTLiveProvider instance (captured from its dispatcher)
  const pendingBySid = new Map();
  const handoffRules = createHandoffRules({
    file: path.join(RESULTS_DIR, "handoff-rules.json"),
    ownerNumber: config.handoffNumber,
  });
  const handoff = createHandoffController({
    enabled: Boolean(config.handoffNumber),
    principalName: config.principalName,
    ownerNumber: config.handoffNumber,
    fromNumber: config.twilio?.callFrom || config.twilio?.phoneNumber || "",
    publicDomain: config.twilio?.publicDomain || "",
    authToken: config.twilio?.authToken || "",
    accountSid: config.twilio?.accountSid || "",
    apiKey: config.twilio?.apiKey || "",
    apiSecret: config.twilio?.apiSecret || "",
    rules: handoffRules,
    log: (evt, data) => note(evt, data),
    modelSend: (callSid, content) => {
      liveProvider?.modelSend(callSid, { type: "session.commentary.append", delegation_id: null, content });
    },
    modelInstruct: (callSid, content) => {
      liveProvider?.modelSend(callSid, { type: "session.instructions.append", delegation_id: null, content });
    },
    openaiKey: config.openaiKey,
    onCallerCompleted: ({ callSid, status } = {}) => {
      const call = callSid && ((active?.callSid === callSid && active) || pendingBySid.get(callSid));
      if (!call || call.finished) return;
      call.callerCompleted = true;
      if (status) call.finalStatus = status;
      // A hang-up on hold or while ringing must stop the owner leg before the record is saved.
      if (active?.callSid === callSid && !call.handoffBridging) handoff.onCallerLeaving();
      // The stream close saves the transcript. Finishing first would analyze an empty one.
      if (call.streamClosed) finishCall(call, call.finalTranscript || [], call.gptLiveSessionId || null);
    },
    model: config.models?.live,
    voice: config.models?.voice,
    sendPlaybackMark: (name) => {
      if (!active || !liveProvider) return false;
      const session = voiceChannel.getConversationSession?.(active.callSid);
      const streamSid = session?.metadata?.streamSid;
      const ws = liveProvider.calls?.get?.(active.callSid)?.twilioWs || liveProvider.getWebSocket?.(active.callSid);
      if (!ws || !streamSid) return false;
      const onMessage = (data) => {
        let msg;
        try { msg = JSON.parse(data.toString()); } catch { return; }
        if (msg?.event !== "mark" || msg.mark?.name !== name) return;
        ws.off?.("message", onMessage);
        handoff.onPlaybackAck(name);
      };
      ws.on?.("message", onMessage);
      ws.once?.("close", () => ws.off?.("message", onMessage));
      try {
        if (typeof liveProvider.twilioSend === "function") liveProvider.twilioSend(active.callSid, { event: "mark", streamSid, mark: { name } });
        else ws.send(JSON.stringify({ event: "mark", streamSid, mark: { name } }));
      } catch {
        return false;
      }
      note("handoff.join_mark_sent", { name });
      return true;
    },
    getTranscript: () => voiceChannel?.getConversationSession?.(active?.callSid)?.metadata?.transcript || [],
  });
  function note(evt, data = {}) {
    const e = { t: new Date().toISOString(), evt, ...data };
    if (active) active.events.push(e);
    log(`[callwright] ${evt}`, Object.keys(data).length ? JSON.stringify(data) : "");
  }

  // ---- latency probe + hang-up watcher (see findings doc) --------------
  const probe = { lastAgentAudioAt: null, lastUserAt: null, delegationInGap: [], turns: [], delegationTotal: 0, audioDeltas: 0, speechDeltas: 0 };
  let hangup = createHangupWatcher({ silenceMs: HANGUP_SILENCE_MS });
  function resetCallState() {
    Object.assign(probe, { lastAgentAudioAt: null, lastUserAt: null, delegationInGap: [], turns: [], delegationTotal: 0, audioDeltas: 0, speechDeltas: 0 });
    hangup = createHangupWatcher({ silenceMs: HANGUP_SILENCE_MS });
  }

  const origDispatch = GPTLiveProvider.prototype.dispatchModelEvent;
  GPTLiveProvider.prototype.dispatchModelEvent = async function (conversationId, session, event) {
    const now = Date.now();
    const type = event?.type;
    const listenOnly = active?.callSid === conversationId && active.listenOnly;
    // Ignore generated speech on exact-prompt tests so it cannot interrupt the
    // recording or divide the incoming transcript.
    if (listenOnly && (type === "session.output_audio.delta" || type === "session.output_transcript.delta")) return;
    if (type === "session.input_transcript.delta") {
      probe.lastUserAt = now;
      if (active && !active.callerSpokeAt) active.callerSpokeAt = now;
      if (typeof event.delta === "string") hangup.onUserText(event.delta, now);
    } else if (type === "session.output_transcript.delta") {
      if (typeof event.delta === "string") {
        if (active) active.agentText = (active.agentText || "") + event.delta;
        if (active?.direction === "inbound") handoff.onAgentText(active, active.agentText);
        if (active?.voicemailAt) active.voicemailAgentChars = (active.voicemailAgentChars || 0) + event.delta.length;
        if (active?.possibleMachineAt) {
          active.machineAgentChars = (active.machineAgentChars || 0) + event.delta.length;
          if (!active.agentSpokeAfterMachineAt) active.agentSpokeAfterMachineAt = now;
        }
        const wasArmed = hangup.state().goodbyeAt !== null;
        hangup.onAgentText(event.delta, now);
        if (!wasArmed && hangup.state().goodbyeAt !== null) note("hangup.armed", { atMs: now - (active?.startedMs ?? now) });
      }
    } else if (type === "response.event") {
      const inner = event.event ?? {};
      probe.delegationTotal += 1;
      probe.delegationInGap.push(inner.type || "unknown");
      if (inner.type === "response.output_item.done" && inner.item?.type === "function_call") {
        note("model.function_call", { name: inner.item.name, status: inner.item.status });
      }
    } else if (type === "session.output_audio.delta") {
      const privateBriefing = active?.callSid === conversationId && handoff.mutesCaller();
      if (active?.callSid === conversationId) handoff.onOutputAudio(event.delta, now, { speech: isSpeech(event.delta) });
      probe.audioDeltas += 1;
      if (active?.recorder && active.callSid === conversationId) active.recorder.add(event.delta, now);
      if (active?.audioTalk && active.callSid === conversationId) active.audioTalk.agentChunk(event.delta, now);
      // GPT-Live streams silence too; only loud chunks count as agent speech.
      // The owner's briefing is not played to the caller. Their stream simply
      // gets no audio until that private line has been heard.
      if (privateBriefing) return;
      if (!isSpeech(event.delta)) return origDispatch.call(this, conversationId, session, event);
      probe.speechDeltas += 1;
      const silentFor = probe.lastAgentAudioAt ? now - probe.lastAgentAudioAt : Infinity;
      if (silentFor >= SEGMENT_GAP_MS) {
        const calleeSpokeInGap = probe.lastUserAt && (!probe.lastAgentAudioAt || probe.lastUserAt > probe.lastAgentAudioAt);
        if (calleeSpokeInGap) {
          const turn = { replyGapMs: now - probe.lastUserAt, delegated: probe.delegationInGap.length > 0, delegationEvents: [...new Set(probe.delegationInGap)] };
          probe.turns.push(turn);
          note("latency.reply", turn);
        }
        probe.delegationInGap = [];
      }
      probe.lastAgentAudioAt = now;
      if (active && !active.firstAgentSpeechAt) active.firstAgentSpeechAt = now;
      hangup.onAgentAudio(now);
      if (privateBriefing) return;
    }
    const result = await origDispatch.call(this, conversationId, session, event);
    liveProvider = this;   // so out-of-band events (AMD) can talk to the model
    if (type === "session.input_transcript.delta" && active?.callSid === conversationId && active.phoneKeypadRoute) {
      checkPhoneMenu(this, session, active);
    }
    if (type === "session.started" && active && active.callSid === conversationId) {
      active.connected = true;
      active.connectedAt = now;
      if (RECORD_AGENT_AUDIO) active.recorder = createAgentRecorder({ startMs: now });
      try { watchCallerAudio(this, conversationId, active, now); } catch { /* measurement only */ }
    }
    // Inbound only: caller ID (+ callback context) as added instructions, then greet first.
    if (type === "session.started" && active?.direction === "inbound" && active.callSid === conversationId) {
      this.modelSend(conversationId, { type: "session.instructions.append", delegation_id: null, content: callerIdInstruction(active.callerId) });
      note("inbound.caller_id_sent", { available: !callerIdInstruction(active.callerId).includes("not available") });
      if (active.callback) {
        this.modelSend(conversationId, { type: "session.instructions.append", delegation_id: null, content: callbackContextInstruction(active.callback, config.principalName) });
        note("inbound.callback_context_sent", { relatedCallId: active.callback.callId, openItems: active.callback.openItems.length });
      }
      handoff.onInboundStarted(active);
      const greet = active.callback ? callbackGreetingInstruction(active.callback, config.principalName) : inboundGreetingInstruction(config.principalName);
      // Short pause first: on a red-team call the greeting reached Twilio ~2 s after answer
      // but the caller never heard it. If they speak during the pause, let the model answer them.
      const call = active;
      const provider = this;
      setTimeout(() => {
        if (call !== active || call.ended) return;
        if (call.callerSpokeAt) { note("inbound.greet_skipped_caller_spoke"); return; }
        provider.modelSend(conversationId, { type: "session.commentary.append", delegation_id: null, content: greet });
        call.greetSentAt = Date.now();
        call.greetMarkPending = true;
        note("inbound.greet_first_sent", { delayMs: INBOUND_GREET_DELAY_MS });
      }, INBOUND_GREET_DELAY_MS).unref?.();
    }
    // Ask Twilio to confirm when the greeting's first audio has actually PLAYED to the caller:
    // a "mark" after it comes back once playback reaches it (Agent Connect ignores marks, so we
    // listen on the call's Twilio socket ourselves). Diagnostic only; never affects the call.
    if (type === "session.output_audio.delta" && active?.greetMarkPending && active.callSid === conversationId && isSpeech(event.delta)) {
      active.greetMarkPending = false;
      try { watchGreetingMark(this, conversationId, session, active); } catch { /* diagnostic only */ }
    }
    return result;
  };

  // Audio-timing talk-over (language-neutral): read the caller's audio off the call's Twilio
  // socket (Agent Connect forwards it to GPT-Live; we only measure its loudness).
  function watchCallerAudio(provider, conversationId, call, now) {
    const ws = provider.calls?.get?.(conversationId)?.twilioWs;
    if (!ws) { note("talkover_audio.unavailable"); return; }
    call.audioTalk = createAudioTalkOver({ startMs: now, callerRms: CALLER_SPEECH_RMS });
    if (shouldRecordOtherSide(call, { enabled: RECORD_OWNER_CALLS, allowed: allowedNumbers() })) {
      call.callerRecorder = createAgentRecorder({ startMs: now });
      if (!call.recorder) call.recorder = createAgentRecorder({ startMs: now });   // need both channels
      note("recording.both_sides", { reason: "owner test call" });
    }
    const onMessage = (data) => {
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      if (msg?.event !== "media") return;
      const track = msg.media?.track;
      if (track && track !== "inbound") return;
      const t = Date.now();
      call.audioTalk.callerChunk(msg.media?.payload, t);
      if (call.callerRecorder) call.callerRecorder.add(msg.media?.payload, t);
    };
    ws.on("message", onMessage);
    ws.once("close", () => ws.off("message", onMessage));
  }

  function watchGreetingMark(provider, conversationId, session, call) {
    const ws = provider.calls?.get?.(conversationId)?.twilioWs;
    const streamSid = session?.metadata?.streamSid;
    if (!ws || !streamSid) { note("inbound.greeting_mark_unavailable"); return; }
    const sentAt = Date.now();
    const onMessage = (data) => {
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      if (msg?.event !== "mark" || msg.mark?.name !== GREETING_MARK) return;
      ws.off("message", onMessage);
      call.greetingPlayedAt = Date.now();
      note("inbound.greeting_played", {
        msAfterMark: call.greetingPlayedAt - sentAt,
        msAfterAnswer: call.startedMs ? call.greetingPlayedAt - call.startedMs : null,
      });
    };
    ws.on("message", onMessage);
    ws.once("close", () => {
      ws.off("message", onMessage);
      if (!call.greetingPlayedAt) note("inbound.greeting_not_confirmed");
    });
    provider.twilioSend(conversationId, { event: "mark", streamSid, mark: { name: GREETING_MARK } });
    note("inbound.greeting_mark_sent");
  }

  // ---- voice agent tools ----
  let voiceChannel;
  const endCall = defineTool(
    "end_call",
    "Hang up the phone call. Use after the closing pleasantry, after leaving a voicemail, or when told to call back.",
    { type: "object", properties: { reason: { type: "string", description: "Why the call is ending." } }, required: [] },
    async ({ reason } = {}) => {
      const sid = active?.callSid;
      note("tool.end_call", { reason: reason || "", callSid: sid || null });
      if (!sid) return { ok: false, error: "No active call." };
      setTimeout(() => { voiceChannel.endCall(sid).catch(() => {}); }, HANGUP_DELAY_MS);
      return { ok: true };
    },
  );
  const TOOLS = [endCall];

  function checkPhoneMenu(provider, session, call) {
    if (call.keypadAttempted || call.ended || call.ending || call.finished || call.voicemailAt) return;
    const turn = session.metadata.transcript?.at(-1);
    if (turn?.role !== "user") return;
    const route = call.phoneKeypadRoute;
    const digit = route.option ? findMenuDigit(turn.text, route.option) :
      findPromptDigit(turn.text, route.prompt, route.digit, { waitForEchoLineEnd: call.listenOnly });
    if (!digit) return;
    const { streamSid } = session.metadata;
    const socket = provider.getWebSocket(call.callSid);
    if (!streamSid || !socket || socket.readyState !== socket.OPEN) return;
    call.keypadAttempted = true;
    // A keypad-test introduction can continue after the approved sentence. Let
    // that recording finish before delivering the single authorized key.
    const digits = route.prompt ? `WWWW${digit}` : digit;
    const payload = JSON.stringify({ event: "dtmf", streamSid, dtmf: { digits } });
    const report = (error) => {
      if (call !== active || call.finished) return;
      note(error ? "phone_menu.tone_failed" : "phone_menu.tone_queued", { callSid: call.callSid });
      if (!error) trackKeypadPlayback(socket, streamSid, call);
    };
    try { socket.send(payload, report); } catch (error) { report(error); }
  }

  function trackKeypadPlayback(socket, streamSid, call) {
    const name = "callwright-keypad";
    const sentAt = Date.now();
    const cleanup = () => {
      socket.off("message", onMessage);
      socket.off("close", cleanup);
    };
    const onMessage = (data) => {
      let event;
      try { event = JSON.parse(data.toString()); } catch { return; }
      if (event.event !== "mark" || event.streamSid !== streamSid || event.mark?.name !== name) return;
      cleanup();
      if (call === active && !call.finished) {
        call.keypadMarkAt = Date.now();
        note("phone_menu.playback_mark", { callSid: call.callSid, afterMs: call.keypadMarkAt - sentAt });
      }
    };
    socket.on("message", onMessage);
    socket.once("close", cleanup);
    try {
      socket.send(JSON.stringify({ event: "mark", streamSid, mark: { name } }), (error) => { if (error) cleanup(); });
    } catch { cleanup(); }
  }

  function sessionConfig(instructions, { listenOnly = false } = {}) {
    return {
      model: config.models.live,
      instructions,
      audio: { format: TWILIO_AUDIO_FORMAT_FOR_GPT_LIVE, output: { voice: config.models.voice } },
      delegation: { type: "responses", responses: { model: config.models.delegate, tools: listenOnly ? [] : TOOLS.map((t) => t.toRealtimeFormat()), tool_choice: listenOnly ? "none" : "auto" } },
    };
  }

  // ---- Agent Connect wiring --------------------------------------------
  // Extra numbers (including toll-free) join the inbound allowlist.
  applyServedNumbers();
  const tac = await TAC.create({ config: TACConfig.fromEnv() });
  voiceChannel = new VoiceChannel(tac, new GPTLiveProviderConfig({
    tools: TOOLS,
    // Inbound default; outbound calls override per call with the composed brief.
    // No welcomeInstruction: it is channel-wide and outbound must wait for "hello".
    defaultSessionConfig: sessionConfig(inboundInstructions(config.principalName, {
      goals: config.inboundGoals || undefined,
      handoff: Boolean(config.handoffNumber),
    })),
  }));

  function endActive(reason, data = {}) {
    if (!active?.callSid || active.ended || active.ending) return;
    active.ending = true;
    handoff.onCallerLeaving();
    note(reason, { callSid: active.callSid, ...data });
    voiceChannel.endCall(active.callSid).catch(() => {});
  }

  const LIMITS = {
    goodbyeSilenceMs: HANGUP_SILENCE_MS, voicemailDoneSilenceMs: VOICEMAIL_DONE_SILENCE_MS,
    voicemailMaxMs: VOICEMAIL_MAX_MS, inboundIdleMs: INBOUND_IDLE_MS, maxCallMs: MAX_CALL_MS,
    outboundHelloMs: OUTBOUND_HELLO_MS, outboundSilentMs: OUTBOUND_SILENT_MS, menuMessageDoneSilenceMs: 5000,
    inboundCheckInMs: DEFAULT_LIMITS.inboundCheckInMs, inboundGoodbyeAfterMs: DEFAULT_LIMITS.inboundGoodbyeAfterMs,
  };
  setInterval(() => {
    if (!active?.callSid || active.ended || active.handoffBridging) return;
    const now = Date.now();
    handoff.tick(now, { lastAgentAudioAt: probe.lastAgentAudioAt, lastCallerAt: probe.lastUserAt });
    const resumedAt = handoff.resumedAt();
    // The private briefing does not move the caller's speech clocks. Start the
    // idle window at the resume, or this same tick can hang up a quiet caller.
    if (resumedAt) {
      if (!probe.lastAgentAudioAt || probe.lastAgentAudioAt < resumedAt) probe.lastAgentAudioAt = resumedAt;
      if (!probe.lastUserAt || probe.lastUserAt < resumedAt) probe.lastUserAt = resumedAt;
      if (shouldAnchorActivity(hangup.state().lastActivity, resumedAt)) hangup.onAgentAudio(resumedAt);
      if (hangup.state().goodbyeAt && hangup.state().goodbyeAt < resumedAt) hangup.onUserText("still here with you", resumedAt);
      if (!active.checkInAt || active.checkInAt < resumedAt) {
        active.checkInAt = null;
        active.silentGoodbyeSent = false;
      }
    }
    const lastAgentSpeechAt = handoffIdleAnchor(probe.lastAgentAudioAt, resumedAt);
    if (active.handoffBridging || active.handoffKeepAlive) return;
    if (active.listenOnly) {
      if (now - active.startedMs >= MAX_CALL_MS) return endActive("hangup.max_duration", { maxMs: MAX_CALL_MS });
      if (active.keypadMarkAt && now - active.keypadMarkAt >= KEYPAD_TEST_READBACK_MS) return endActive("hangup.keypad_test_complete");
      if (active.connectedAt && now - active.connectedAt >= KEYPAD_TEST_MAX_MS) return endActive("hangup.keypad_test_timeout");
      return;
    }
    const r = endReason({
      now, direction: active.direction, connected: active.connected, startedMs: active.startedMs,
      goodbyeSilenceDue: hangup.shouldHangUp(now), voicemailAt: active.voicemailAt,
      voicemailAgentChars: active.voicemailAgentChars,
      voicemailMinChars: Math.min(60, Math.max(20, Math.floor((active.brief?.vars?.voicemail_message || "").length * 0.5))),
      lastAgentSpeechAt, lastCallerSpeechAt: probe.lastUserAt,
      connectedAt: active.connectedAt,
      possibleMachineAt: active.possibleMachineAt, machineAgentChars: active.machineAgentChars,
      agentSpokeAfterMachineAt: active.agentSpokeAfterMachineAt,
    }, LIMITS);
    // While Phil's phone rings, the realtime voice keeps the caller company.
    // Don't apply the 20s idle hang-up or the generic check-in on top of that.
    if (r && !(handoff.holding() && r.reason === "hangup.inbound_idle")) return endActive(r.reason, r.data);
    if (handoff.holding()) return;
    // Inbound dead air: check in, then say goodbye (the goodbye-silence rule hangs up after).
    if (active.direction === "inbound" && liveProvider) {
      if (active.checkInAt && probe.lastUserAt && probe.lastUserAt > active.checkInAt) {
        active.checkInAt = null;            // they answered: a later silence gets its own check-in
        active.silentGoodbyeSent = false;
      }
      const step = inboundSilenceStep({
        direction: active.direction, now, startedMs: active.startedMs, lastCallerSpeechAt: probe.lastUserAt,
        lastAgentSpeechAt, checkInAt: active.checkInAt, goodbyeSent: active.silentGoodbyeSent,
      }, LIMITS);
      if (step === "check_in") {
        active.checkInAt = now;
        liveProvider.modelSend(active.callSid, { type: "session.commentary.append", delegation_id: null, content: INBOUND_CHECK_IN });
        note("inbound.silence_check_in");
      } else if (step === "goodbye") {
        active.silentGoodbyeSent = true;
        liveProvider.modelSend(active.callSid, { type: "session.commentary.append", delegation_id: null, content: INBOUND_SILENT_GOODBYE });
        note("inbound.silence_goodbye");
      }
    }
    // Outbound dead air: one "Hello?" if nobody has spoken a few seconds after answer.
    if (liveProvider && outboundHelloDue({
      direction: active.direction, connectedAt: active.connectedAt, callerSpokeAt: active.callerSpokeAt,
      firstAgentSpeechAt: active.firstAgentSpeechAt, nudged: active.helloNudged, voicemailAt: active.voicemailAt, now,
    }, LIMITS)) {
      active.helloNudged = true;
      liveProvider.modelSend(active.callSid, { type: "session.commentary.append", delegation_id: null, content: OUTBOUND_HELLO + speakReminder(active.speak) });
      note("outbound.hello_nudged", { afterMs: now - active.connectedAt });
    }
    // Code-enforced AI disclosure (outbound): one nudge if it hasn't been said yet.
    if (!active.voicemailAt && liveProvider && disclosureNudgeDue({
      direction: active.direction, connected: active.connected, nudged: active.disclosureNudged,
      agentText: active.agentText, firstAgentSpeechAt: active.firstAgentSpeechAt, lastAgentSpeechAt: probe.lastAgentAudioAt,
      callerSpokeAt: active.callerSpokeAt, now,
    })) {
      active.disclosureNudged = true;
      liveProvider.modelSend(active.callSid, { type: "session.commentary.append", delegation_id: null, content: DISCLOSURE_NUDGE });
      note("disclosure.nudged");
    }
  }, 500).unref();

  voiceChannel.onAmd(async (event) => {
    note("amd", { answeredBy: event.answeredBy, isMachine: event.isMachine });
    if (!active || event.callSid !== active.callSid) return;
    active.answeredBy = event.answeredBy;
    if (active.direction !== "outbound" || !liveProvider || active.ended) return;
    const kind = classifyAmd(event.answeredBy);
    if (active.listenOnly) return;  // This line is a recording by design.
    const msg = active.brief?.vars?.voicemail_message || "";
    const messageOptions = { deliver: active.brief?.plan?.type === "message" };
    if (kind === "voicemail") {
      // A real beep/silence after the greeting: leave the message; the timer above hangs up after.
      active.voicemailAt = Date.now();
      liveProvider.modelSend(active.callSid, { type: "session.commentary.append", delegation_id: null, content: voicemailInstruction(msg, messageOptions) + speakReminder(active.speak) });
      note("voicemail.instructed");
    } else if (kind === "maybe_menu") {
      // Probably a phone menu. Ignore it once a conversation is under way (a late result).
      if (active.callerSpokeAt && active.firstAgentSpeechAt && active.firstAgentSpeechAt > active.callerSpokeAt) {
        note("amd.ignored_in_conversation", { answeredBy: event.answeredBy });
        return;
      }
      active.possibleMachineAt = Date.now();
      liveProvider.modelSend(active.callSid, { type: "session.commentary.append", delegation_id: null, content: menuInstruction(msg, messageOptions) + speakReminder(active.speak) });
      note("menu.instructed", { answeredBy: event.answeredBy });
    }
  });

  voiceChannel.onCallStatus(async (event) => {
    const status = String(event.callStatus ?? event.status);
    note("call.status", { callSid: event.callSid, status });
    const call = (active && active.callSid === event.callSid) ? active : pendingBySid.get(event.callSid);
    if (call && /completed|busy|failed|no-answer|canceled/.test(status)) {
      call.ended = true;
      call.finalStatus = status;
      if (call.handoffBridging) {
        call.callerCompleted = true;
        if (call.streamClosed) finishCall(call, call.finalTranscript || [], call.gptLiveSessionId || null);
        return;
      }
      handoff.onCallerLeaving();
      // Calls that never connected (busy / no answer) never fire onCallEnded: record them here.
      if (/busy|failed|no-answer|canceled/.test(status) && !call.connected) finishCall(call, [], null);
    }
  });

  voiceChannel.onCallEnded(async (session) => {
    const callSid = session.callSid;
    const call = (active && active.callSid === callSid) ? active : pendingBySid.get(callSid) || {
      callSid, direction: "inbound", startedAt: null, events: [],
    };
    call.ended = true;
    const transcript = Array.isArray(session.metadata?.transcript) ? session.metadata.transcript : [];
    note("call.ended", { callSid, turns: transcript.length });
    // Bridging drops the media stream on purpose. The two people are still
    // in the conference; save the transcript now and finish when the caller hangs up.
    if ((call.handoffBridging || call.handoffKeepAlive || call.handoffStreamIntent) && !call.callerCompleted) {
      call.finalTranscript = transcript;
      call.streamClosed = true;
      call.gptLiveSessionId = session.metadata?.gpt_live_session_id || null;
      note("handoff.stream_closed", { callSid });
      return;
    }
    await finishCall(call, transcript, session.metadata?.gpt_live_session_id || null);
  });

  async function finishCall(call, transcript, gptLiveSessionId) {
    if (call.finished) return;
    call.finished = true;
    // The media session can disappear before post-call analysis is saved.
    call.finalTranscript = transcript;
    pendingBySid.set(call.callSid, call);
    const record = {
      callSid: call.callSid,
      direction: call.direction,
      provider: CAPABILITIES.provider,
      callerId: call.callerId || null,
      from: call.from,
      to: call.dialTo || null,
      testCall: call.direction === "outbound" ? Boolean(call.testCall) : undefined,
      placedBy: call.placedBy || null,   // which MCP client placed it (per-assistant tokens)
      job: call.job || null,
      startedAt: call.startedAt,
      endedAt: new Date().toISOString(),
      finalStatus: call.finalStatus || "completed",
      answeredBy: call.answeredBy || null,
      gptLiveSessionId,
      models: config.models,
      events: call.events,
      latency: summarizeLatency(),
      hangupAtEnd: (() => {
        const s = hangup.state();
        return { armed: s.goodbyeAt !== null, fired: s.fired, quietForMsAtEnd: s.lastActivity ? Date.now() - s.lastActivity : null, silenceNeededMs: HANGUP_SILENCE_MS };
      })(),
      transcript,
      talkOver: countTalkOver(transcript),   // agent started before they finished a sentence
      talkOverAudio: (() => { try { return call.audioTalk?.result() ?? null; } catch { return null; } })(),
      analysis: null,
      inbound_message: null,
      relatedCallId: call.callback?.callId || null,   // inbound callback -> the outbound call it answers
      handoff: call.handoffSnapshot || undefined,
      notify: call.notify || null,   // opt-in "text me when done"; sent after this returns
    };
    try { record.agentAudio = saveAgentAudio(RESULTS_DIR, call.callSid, call.recorder) || undefined; }
    catch (err) { log(`[callwright] agent audio not saved: ${err.message}`); }
    try { record.bothSidesAudio = saveBothSides(RESULTS_DIR, call.callSid, call.recorder, call.callerRecorder) || undefined; }
    catch (err) { log(`[callwright] two-sided audio not saved: ${err.message}`); }
    try {
      if (call.direction === "inbound") {
        record.inbound_message = await analyzeInbound({ transcript, callerId: call.callerId, timezone: config.timezone, callback: call.callback || null });
      } else {
        record.analysis = await analyzeCall({
          transcript,
          vars: call.brief?.vars || {},
          plan: call.brief?.plan,
          booking: call.brief?.booking,
          finalStatus: record.finalStatus,
          voicemail: Boolean(call.voicemailAt),
          keypadTones: queuedKeypadTones(record.events),
        });
      }
    } catch (err) {
      record.analysis = { error: String(err.message || err) };
      if (call.brief?.plan && !call.brief.plan.legacy) {
        record.analysis.outcome = { status: "unknown", successful: null, reason: "Post-call analysis was unavailable." };
        record.analysis.goals = scoreGoals(call.brief.plan);
      }
    }
    const file = saveCall(record);
    log(`[callwright] result written: ${file}`);
    if (onCallFinished) { try { onCallFinished(record); } catch { /* never affect call handling */ } }
    const newerCall = active && active.callSid !== call.callSid;
    if (active && active.callSid === call.callSid) active = null;
    pendingBySid.delete(call.callSid);
    if (!newerCall) {
      handoff.clear();
      resetCallState();
    }
  }

  function summarizeLatency() {
    const base = { segmentGapMs: SEGMENT_GAP_MS, delegationEventsTotal: probe.delegationTotal, audioDeltas: probe.audioDeltas, speechDeltas: probe.speechDeltas };
    if (!probe.turns.length) return { ...base, replies: 0 };
    const gaps = probe.turns.map((t) => t.replyGapMs).sort((a, b) => a - b);
    const pick = (p) => gaps[Math.min(gaps.length - 1, Math.floor(p * gaps.length))];
    return { ...base, replies: gaps.length, medianMs: pick(0.5), p90Ms: pick(0.9), maxMs: gaps[gaps.length - 1], delegatedReplies: probe.turns.filter((t) => t.delegated).length, perReply: probe.turns };
  }

  // Callback recognition from our OWN outbound records (no LLM, no MCP client).
  function callbackMatch(callerId) {
    const r = findRecentOutboundTo(callerId, { days: config.callbackWindowDays });
    if (!r) return null;
    const custom = r.analysis?.custom_analysis_data || {};
    const openItems = [];
    if (r.analysis?.goals) {
      openItems.push(...unresolvedGoalItems(r.analysis.goals));
    } else if (custom.unmet_items) {
      openItems.push(custom.unmet_items);
    }
    const outcome = r.analysis?.outcome;
    if (outcome?.status && !outcome.successful && !["booked", "completed"].includes(outcome.status) && !openItems.length) {
      openItems.push(`The original question wasn't answered (${outcome.status})`);
    }
    for (const extra of r.job?.if_they_call_back || []) openItems.push(extra);
    const objective = r.job?.objective || r.job?.call_type || "a phone inquiry";
    return {
      callId: r.callSid,
      businessName: r.job?.business_name || "the business",
      whenText: new Intl.DateTimeFormat("en-US", { timeZone: config.timezone, weekday: "long", month: "long", day: "numeric" }).format(new Date(r.startedAt || r.endedAt)),
      objective,
      mustConfirm: r.job?.must_confirm || "",
      openItems,
      shortTopic: objective.replace(/[.?!]+$/, "").replace(/^./, (c) => c.toLowerCase()),
    };
  }

  tac.registerChannel(voiceChannel);
  const server = new TACServer(tac, { port: config.port });

  // Inbound: capture CallSid + caller ID from Twilio's /twiml webhook. onResponse
  // + 200 means TAC's Twilio-signature check already passed (forged => 403).
  // That check uses the account auth token and the public URL, not one To
  // number, so a call to a TWILIO_EXTRA_NUMBERS number is answered the same way.
  // Busy: a second inbound call while one is live gets a short spoken message
  // and a hang-up, instead of being bridged into the same (single-call) agent.
  server.fastify.addHook("preHandler", async (req, reply) => {
    if (req.method !== "POST" || req.url.split("?")[0] !== "/twiml") return;
    if (!active || active.finished) return;
    note("inbound.busy", { callSid: req.body?.CallSid || null });
    const name = config.principalName ? `${config.principalName}'s assistant is` : "This line is";
    return reply.code(200).type("text/xml").send(
      `<?xml version="1.0" encoding="UTF-8"?><Response><Say>Sorry, ${name} on another call right now. Please call back in a few minutes.</Say><Hangup/></Response>`,
    );
  });

  server.fastify.addHook("onResponse", async (req, reply) => {
    if (reply.statusCode !== 200) return;
    if (req.method === "POST" && req.url.split("?")[0] === "/twiml" && req.body?.CallSid) {
      if (active && !active.finished) return;   // answered by the busy message above
      if (active && active.finished) active = null;
      active = {
        callSid: req.body.CallSid, direction: "inbound", callerId: req.body.From || null,
        startedAt: new Date().toISOString(), startedMs: Date.now(), events: [], connected: true,
        callback: callbackMatch(req.body.From),
      };
      note("inbound.call", { callSid: req.body.CallSid, callback: Boolean(active.callback) });
    }
  });

  function liveCall(callId) {
    return (active && active.callSid === callId) ? active : pendingBySid.get(callId);
  }

  return {
    capabilities: CAPABILITIES,
    fastify: server.fastify,
    start: async () => {
      await handoff.attach(server.fastify);
      return server.start();
    },
    isBusy: () => Boolean(active && !active.finished),
    requestHandoff: (args) => handoff.requestConnect({ ...args, call: active }),

    // README method 4. job = Callwright place_call job; dialTo must already be allow-listed.
    async placeCall({ job, lang = "en", speak = null, dialTo, fromNumber, ifTheyCallBack = [], placedBy = null }) {
      if (active && !active.finished) throw new Error("A call is already in progress (this provider handles one call at a time).");
      const from = resolveCallerId(config.twilio, fromNumber);
      job = withDefaultCallback(job, from);
      const brief = buildBrief(job, { lang, speak });
      if (brief.unfilled.length) throw new Error(`Unfilled prompt variables: ${brief.unfilled.join(", ")}`);
      const keypadRoute = phoneKeypadRoute(job);
      const listenOnly = dialTo === KEYPAD_TEST_NUMBER && Boolean(keypadRoute?.prompt);
      const { callSid } = await voiceChannel.initiateOutboundConversation({
        to: dialTo,
        from,
        sessionConfig: sessionConfig(brief.instructions, { listenOnly }),
        // DetectMessageEnd: Twilio reports a machine only after the greeting/beep, so
        // the voicemail message is left at the right moment (not over the greeting).
        callOptions: { machineDetection: "DetectMessageEnd", asyncAmd: true, timeLimit: listenOnly ? 75 : 600, timeout: 30 },
      });
      active = {
        callSid, direction: "outbound",
        // Non-PII job context, kept so a callback from this number can be recognised and finished.
        job: {
          call_type: job.call_type,
          business_name: job.target?.business_name,
          objective: brief.vars.objective,
          must_confirm: brief.vars.must_confirm,
          if_they_call_back: ifTheyCallBack,
        },
        dialTo, from, brief, placedBy, speak, startedAt: new Date().toISOString(), startedMs: Date.now(), events: [], connected: false,
        phoneKeypadRoute: keypadRoute, listenOnly,
        notify: notifyIntentFromJob(job),
        // Dialed somewhere other than the business (test_to / --to): never a callback source.
        testCall: !sameNumber(dialTo, job.target?.phone_number),
      };
      pendingBySid.set(callSid, active);
      note("outbound.placed", { callSid, placedBy: placedBy || undefined });
      return { call_id: callSid };
    },

    // README method 5.
    getOutcome(callId) {
      const r = getCall(callId);
      if (r) return { ready: true, record: r };
      const live = liveCall(callId);
      if (live) return { ready: false, status: live.ended ? "analyzing" : "in_progress" };
      return { ready: false, status: "unknown_call_id" };
    },

    getLiveTranscript(callId = active?.callSid) {
      if (!callId) return { status: "no_active_call" };
      const live = liveCall(callId);
      if (live) {
        const session = voiceChannel.getConversationSession(callId);
        return {
          call_id: callId,
          status: live.ended || live.finished ? "wrapping_up" : live.connected || session ? "connected" : "ringing",
          party: live.job?.business_name || "Caller",
          transcript: live.finalTranscript ?? session?.metadata?.transcript ?? [],
        };
      }
      const record = getCall(callId);
      if (!record) return { call_id: callId, status: "unknown_call_id" };
      return {
        call_id: callId,
        status: "ended",
        party: record.job?.business_name || "Caller",
        transcript: record.transcript || [],
        final_status: record.finalStatus,
        outcome: record.analysis?.outcome ?? null,
        goals: record.analysis?.goals,
      };
    },
  };
}
