import { randomUUID } from "node:crypto";
import websocket from "@fastify/websocket";
import twilio from "twilio";
import { GPTLiveProvider, GPTLiveProviderConfig } from "twilio-agent-connect";
import { isSpeech } from "./audio.mjs";
import { liveSessionConfig } from "./live-session.mjs";

const CALL_SID = /^CA[0-9a-f]{32}$/i;
const APP_SID = /^AP[0-9a-f]{32}$/i;
const CONFERENCE_SID = /^CF[0-9a-f]{32}$/i;
const QUIET_MS = 700;
const OWNER_TERMINAL_STATUSES = new Set(["failed", "busy", "no-answer", "canceled", "completed"]);

export function threeWayTrialSettings(raw) {
  if (!raw) return null;
  const [app, caller, called, expiry, routeKey, ...rest] = raw.split(",");
  const number = /^\+[1-9]\d{7,14}$/;
  const expiresAt = Date.parse(expiry);
  if (!APP_SID.test(app) || !number.test(caller) || !number.test(called) ||
      !Number.isFinite(expiresAt) || !/^[a-f0-9]{32}$/i.test(routeKey || "") || rest.length) return null;
  return { app, caller, called, expiresAt, routeKey };
}

export async function registerThreeWayTrial(fastify, { settings, client, config, log, onIdle = () => {} }) {
  const { publicDomain: domain, authToken } = config.twilio;
  const target = config.handoffTarget;
  if (!/^\+[1-9]\d{7,14}$/.test(target || "") || target === settings.caller ||
      config.twilio.callerIdOptions.includes(target) || !config.twilio.callerIdOptions.includes(settings.called)) {
    return null;
  }
  // TACServer.start checks for this decorator before registering WebSocket support.
  if (!fastify.hasDecorator("websocketServer")) await fastify.register(websocket);

  let trial;
  const path = (step) => "/three-way-trial/" + step;
  const url = (step) => "https://" + domain + path(step);
  const note = (event, details = {}) => log("[callwright] three_way_trial." + event, JSON.stringify({ callSid: trial?.parent, ...details }));
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const xml = () => new twilio.twiml.VoiceResponse();

  function signed(request, scheme = "https") {
    const signature = request.headers["x-twilio-signature"];
    return typeof signature === "string" && twilio.validateRequest(
      authToken, signature, scheme + "://" + domain + request.url, request.body || {},
    );
  }
  function conference(role) {
    const response = xml();
    response.dial().conference({
      beep: "false", waitUrl: "", participantLabel: role,
      startConferenceOnEnter: true, endConferenceOnExit: true,
      statusCallback: url("events/" + trial.id), statusCallbackMethod: "POST",
      statusCallbackEvent: ["start", "end", "join", "leave"],
    }, trial.room);
    // Startup fallback is explicit. Twilio can continue past Dial when the
    // conference ends, including when the caller has already disconnected.
    response.hangup();
    return response.toString();
  }

  function inbound(request) {
    if (!signed(request) || request.method !== "POST" || request.url !== "/twiml") return null;
    const { From, To, CallSid } = request.body || {};
    if (From !== settings.caller || To !== settings.called || !CALL_SID.test(CallSid || "")) return null;
    if (trial) return CallSid === trial.parent && !trial.ended ? conference("caller") : null;
    if (Date.now() >= settings.expiresAt) return null;
    const id = randomUUID();
    trial = { id, parent: CallSid, room: "callwright-three-way-" + id };
    note("caller_admitted");
    return conference("caller");
  }

  async function fallBack() {
    if (trial.ended || trial.modelReady) return;
    trial.ended = true;
    clearTimeout(trial.agentDeadline);
    trial.socket?.close();
    onIdle(trial.parent);
    try {
      await client().calls(trial.parent).update({
        url: "https://" + domain + "/twiml?handoff_fallback=1", method: "POST",
      });
      note("fallback_requested");
    } catch { note("fallback_failed"); }
  }

  async function addAgent() {
    trial.agentRequested = true;
    trial.agentDeadline = setTimeout(() => void fallBack(), 12_000).unref();
    try {
      await client().conferences(trial.conference).participants.create({
        from: settings.called,
        to: "app:" + settings.app,
        label: "agent", beep: "false", endConferenceOnExit: false, startConferenceOnEnter: true,
      });
      note("agent_leg_requested");
    } catch (error) {
      note("agent_leg_failed", { status: error.status, code: error.code });
      await fallBack();
    }
  }

  function cancelOwnerLeg() {
    trial.abandonOwner = true;
    clearTimeout(trial.ownerDeadline);
    clearTimeout(trial.ownerJoinGrace);
    const sid = trial.ownerSid;
    if (!sid || trial.ownerJoinedAt || trial.ownerCancelled) return;
    trial.ownerCancelled = true;
    const calls = client().calls;
    if (typeof calls !== "function") return;
    void Promise.resolve(calls(sid).update({ status: "completed" })).catch(() => note("owner_cancel_failed"));
  }

  function ownerUnavailable(status) {
    if (trial.ended || trial.ownerJoinedAt || trial.ownerFailure) return;
    clearTimeout(trial.ownerDeadline);
    clearTimeout(trial.ownerJoinGrace);
    trial.ownerFailure = status;
    note("owner_unavailable", { status });
    trial.announceMiss?.();
  }

  async function ringOwner() {
    trial.ownerRequested = true;
    trial.ownerDeadline = setTimeout(() => ownerUnavailable("status_timeout"), 45_000).unref();
    try {
      const leg = await client().calls.create({
        from: settings.called, to: target, timeout: 20,
        url: url("screen/" + trial.id), method: "POST",
        statusCallback: url("owner-status/" + trial.id), statusCallbackMethod: "POST",
        statusCallbackEvent: ["completed"],
      });
      trial.ownerSid ??= leg.sid;
      note("owner_ring_requested");
      if (trial.abandonOwner || trial.ended) {
        cancelOwnerLeg();
        return;
      }
      if (OWNER_TERMINAL_STATUSES.has(leg.status)) ownerUnavailable(leg.status);
    } catch (error) {
      note("owner_ring_failed", { status: error.status, code: error.code });
      // A failed HTTP response can still leave a live Twilio leg. Wait for
      // its status callback or our local deadline after an ambiguous failure.
      if (error.status >= 400 && error.status < 500) ownerUnavailable("request_rejected");
    }
  }

  fastify.post(path("agent"), (request, reply) => {
    if (!signed(request)) return reply.code(403).send();
    const leg = request.body?.CallSid;
    const valid = trial && !trial.ended && trial.agentRequested && request.query?.trial === settings.routeKey &&
      CALL_SID.test(leg || "") && (!trial.agentLeg || trial.agentLeg === leg);
    if (!valid) return reply.code(404).send();
    trial.agentLeg = leg;
    const response = xml();
    response.connect().stream({ url: "wss://" + domain + path("audio/" + trial.id) });
    response.hangup();
    return reply.type("text/xml").send(response.toString());
  });

  fastify.post(path(":step/:id"), (request, reply) => {
    if (!signed(request)) return reply.code(403).send();
    const { id, step } = request.params;
    if (!trial || id !== trial.id) return reply.code(404).send();
    const { CallSid, CallStatus, Digits, ConferenceSid, StatusCallbackEvent, ParticipantLabel } = request.body || {};
    if (step === "events") {
      if (!CONFERENCE_SID.test(ConferenceSid || "") || (trial.conference && trial.conference !== ConferenceSid)) return reply.code(204).send();
      if (StatusCallbackEvent === "participant-join" && ParticipantLabel === "caller" && CallSid === trial.parent && !trial.agentRequested) {
        trial.conference = ConferenceSid;
        void addAgent();
      }
      if (StatusCallbackEvent === "participant-join" && ParticipantLabel === "owner" &&
          CallSid === trial.ownerSid && trial.ownerAccepted && !trial.ownerJoinedAt && !trial.ownerFailure) {
        clearTimeout(trial.ownerDeadline);
        clearTimeout(trial.ownerJoinGrace);
        trial.ownerJoinedAt = Date.now();
        note("owner_joined");
        trial.introduce?.();
      }
      if (StatusCallbackEvent === "participant-leave" && ParticipantLabel === "agent") note("agent_left_conference");
      if (StatusCallbackEvent === "participant-leave" && ParticipantLabel === "caller" && CallSid === trial.parent && !trial.ownerJoinedAt) {
        note("caller_left");
        if (!trial.ended) {
          trial.ended = true;
          clearTimeout(trial.agentDeadline);
          onIdle(trial.parent);
        }
        cancelOwnerLeg();
      }
      if (StatusCallbackEvent === "conference-end") {
        if (!trial.ended) {
          trial.ended = true;
          clearTimeout(trial.agentDeadline);
          clearTimeout(trial.ownerDeadline);
          clearTimeout(trial.ownerJoinGrace);
          trial.socket?.close();
          note("conference_ended", { afterDepartureMs: trial.departedAt ? Date.now() - trial.departedAt : undefined });
          onIdle(trial.parent);
        }
        if (!trial.ownerJoinedAt) cancelOwnerLeg();
      }
      return reply.code(204).send();
    }
    if (trial.ended || !trial.ownerRequested || !CALL_SID.test(CallSid || "") ||
        (trial.ownerSid && trial.ownerSid !== CallSid)) return reply.code(404).send();
    trial.ownerSid ??= CallSid;
    if (step === "owner-status") {
      if (!trial.ownerJoinedAt && !trial.ownerFailure && OWNER_TERMINAL_STATUSES.has(CallStatus)) {
        if (!trial.ownerAccepted) {
          ownerUnavailable(CallStatus);
        } else if (!trial.ownerJoinGrace) {
          // The final call status can arrive before the conference join event.
          trial.ownerJoinGrace = setTimeout(() => ownerUnavailable(CallStatus), 2000).unref();
        }
      }
      return reply.code(204).send();
    }
    if (trial.ownerFailure) {
      const response = xml();
      response.hangup();
      return reply.type("text/xml").send(response.toString());
    }
    if (step === "accept" && Digits === "1") {
      trial.ownerAccepted = true;
      return reply.type("text/xml").send(conference("owner"));
    }
    const response = xml();
    if (step === "screen") {
      response.gather({ input: "dtmf", numDigits: 1, timeout: 6, action: url("accept/" + id) })
        .say("Callwright is connecting your three-way test. Press one to join.");
    }
    response.hangup();
    return reply.type("text/xml").send(response.toString());
  });

  fastify.get(path("audio/:id"), { websocket: true }, (socket, request) => {
    if (!signed(request, "wss") || !trial || request.params.id !== trial.id ||
        trial.ended || !trial.agentLeg || trial.socket) {
      socket.close(1008);
      return;
    }
    trial.socket = socket;
    const session = { metadata: {} };
    const closed = Promise.withResolvers();
    const id = trial.id;
    let modelStarted;
    let opening;
    let outbound = "";
    let inboundText = "";
    let lastAgentAudio = 0;
    let pendingMark;
    let departureCheck;
    let leaveDeadline;
    const commentary = (content) => provider.modelSend(id, { type: "session.commentary.append", delegation_id: null, content });
    function message(event, fields) {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify({ event, streamSid: session.metadata.streamSid, ...fields }));
    }
    function leave(played) {
      if (trial.departedAt || trial.ended) return;
      trial.departedAt = Date.now();
      note("agent_departing", { goodbyePlayed: played });
      // Closing just this stream resumes its TwiML at Hangup. The AI
      // participant has endConferenceOnExit=false.
      socket.close();
    }
    trial.announceMiss = () => {
      commentary("Call control: the attempt to reach Phil ended without connecting. Say at the next natural pause: I couldn't connect you to Phil. I can pass along what you've already told me. Ask if the caller has anything else to add and wrap up without repeating questions they answered.");
    };
    trial.introduce = () => {
      outbound = "";
      commentary("Call control: Phil has joined the live conference. Introduce the caller and recap the reason and amount, using what they told you. Ask if Phil wants one detail repeated. Let him answer before you speak again. After answering, say exactly: I'll let you two talk.");
      leaveDeadline = setTimeout(() => leave(false), 35_000).unref();
    };
    class TrialProvider extends GPTLiveProvider {
      async dispatchModelEvent(conversationId, modelSession, event) {
        if (event.type === "session.started") {
          modelStarted = true;
          trial.modelReady = true;
          clearTimeout(trial.agentDeadline);
          note("live_session_started");
          commentary("Greet the caller now as Phil's AI assistant and ask how you can help.");
        } else if (event.type === "error") {
          const code = event.error?.code;
          note("live_error", { code: typeof code === "string" && /^[\w-]{1,80}$/.test(code) ? code : undefined });
          if (!modelStarted) void fallBack();
        } else if (event.type === "session.input_transcript.delta") {
          inboundText = (inboundText + (event.delta || "")).slice(-1200);
          if (!trial.ownerRequested && /\bsarah\b/i.test(inboundText) && /\bkia\b/i.test(inboundText)) void ringOwner();
        } else if (event.type === "session.output_transcript.delta" && trial.ownerJoinedAt) {
          outbound = (outbound + (event.delta || "")).slice(-2000);
        } else if (event.type === "session.output_audio.delta") {
          if (pendingMark || trial.departedAt) return;
          if (isSpeech(event.delta)) {
            lastAgentAudio = Date.now();
            if (trial.ownerJoinedAt && !trial.firstAudio) {
              trial.firstAudio = true;
              note("first_audio_after_join", { ms: lastAgentAudio - trial.ownerJoinedAt });
            }
          }
        }
        return super.dispatchModelEvent(conversationId, modelSession, event);
      }
    }
    const phoneChannel = {
      getLoggerInternal: () => logger,
      getConversationSession: () => session,
      async releaseSessionInternal() {},
    };
    const instructions = "You are Phil's live AI phone assistant. Take a message and ask one relevant question at a time while Phil's phone rings. "
      + "Only trusted call control can tell you Phil joined or to introduce the caller. Do not promise a connection. "
      + "When both people are on, use only facts the caller shared. Let Phil ask a quick follow-up. "
      + "After answering or when they say they are ready, end with the exact words: I'll let you two talk. Then remain silent.";
    const provider = new TrialProvider(phoneChannel, {}, new GPTLiveProviderConfig({
      openaiApiKey: config.openaiKey,
      tools: [],
      defaultSessionConfig: liveSessionConfig(config.models, instructions, []),
    }));
    socket.on("message", (data) => {
      let frame;
      try { frame = JSON.parse(data.toString()); } catch { return; }
      if (frame.event === "start" && !opening) {
        if (frame.start?.callSid !== trial.agentLeg || !frame.streamSid) { socket.close(1008); return; }
        opening = true;
        session.metadata.streamSid = frame.streamSid;
        provider.calls.set(id, { twilioWs: socket, modelWs: null, closed: closed.promise, markClosed: closed.resolve });
        void provider.connectModel(id).catch(() => { note("live_connect_failed"); socket.close(); });
        return;
      }
      if (!opening || frame.streamSid !== session.metadata.streamSid) return;
      if (modelStarted && frame.event === "media" && frame.media?.payload) {
        provider.modelSend(id, { type: "session.input_audio.append", audio: frame.media.payload });
      }
      if (frame.event === "mark" && pendingMark && frame.mark?.name === pendingMark) leave(true);
    });
    departureCheck = setInterval(() => {
      if (!trial.ownerJoinedAt || pendingMark || !lastAgentAudio || Date.now() - lastAgentAudio < QUIET_MS ||
          !/\b(?:i['’]ll|i will) let you two talk[.!]?\s*$/i.test(outbound)) return;
      pendingMark = randomUUID();
      message("mark", { mark: { name: pendingMark } });
    }, 100).unref();
    socket.on("close", () => {
      clearInterval(departureCheck);
      clearTimeout(leaveDeadline);
      clearTimeout(trial.ownerDeadline);
      clearTimeout(trial.ownerJoinGrace);
      void provider.cleanupCall(id).catch(() => {});
      if (!trial.ownerJoinedAt) cancelOwnerLeg();
      // leave() and conference-end close this socket on purpose. An unexpected
      // close after the model is up, before Phil joins, would otherwise leave
      // the caller in a silent conference: this leg does not end the room.
      const intentional = trial.departedAt || trial.ended || trial.ownerJoinedAt || !modelStarted;
      if (intentional) {
        note("audio_closed");
        return;
      }
      trial.ended = true;
      clearTimeout(trial.agentDeadline);
      const parent = trial.parent;
      note("audio_closed");
      onIdle(parent);
      void Promise.resolve(client().calls(parent).update({
        url: "https://" + domain + "/twiml?handoff_fallback=1", method: "POST",
      })).then(() => note("fallback_requested")).catch(() => note("fallback_failed"));
    });
  });


  return { inbound };
}

