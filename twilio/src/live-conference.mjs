import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import websocket from "@fastify/websocket";
import twilio from "twilio";
import { isSpeech } from "./audio.mjs";
import { TRANSCRIPTION_NOTICE } from "./handoff-brief.mjs";
import { twilioVoice } from "./voice-clips.mjs";
import { HANDOFF_WAIT_MS, handoffWaitLine } from "./handoff.mjs";

const CALL_SID = /^CA[0-9a-f]{32}$/i;
const CONF_SID = /^CF[0-9a-f]{32}$/i;
const APP_SID = /^AP[0-9a-f]{32}$/i;
const TERMINAL_QUIET_MS = 700;
// The whole notice, then the goodbye. A notice that was cut short does not match.
const NOTICE_THEN_GOODBYE = /\bthis call is being transcribed\b.*\b(?:i['’]ll|i will) let you two talk[.!]?\s*$/i;

export function liveConferenceSettings(appSid, routeKey) {
  return APP_SID.test(appSid || "") && /^[0-9a-f]{32}$/i.test(routeKey || "") ? { appSid, routeKey } : null;
}

function mediaAsCaller(socket, room, onClose, onMark) {
  const relay = new EventEmitter();
  for (const key of ["OPEN", "readyState"]) Object.defineProperty(relay, key, { get: () => socket[key] });
  for (const method of ["send", "close", "terminate"]) relay[method] = socket[method].bind(socket);
  socket.on("message", (data, isBinary) => {
    let frame;
    try { frame = JSON.parse(data.toString()); } catch { socket.close(1008); return; }
    if (!room.streamSid) {
      if (frame.event === "connected") return;
      if (frame.event !== "start" || frame.start?.callSid !== room.agentLeg ||
          !/^MZ[0-9a-f]{32}$/i.test(frame.start?.streamSid || "")) {
        socket.close(1008);
        return;
      }
      room.streamSid = frame.start.streamSid;
      // Keep one GPT-Live session and record under the original caller SID.
      frame.start.callSid = room.parent;
      relay.emit("message", Buffer.from(JSON.stringify(frame)), isBinary);
      return;
    }
    if (frame.streamSid !== room.streamSid || frame.event === "start") return;
    if (frame.event === "mark") onMark(room, frame.mark?.name);
    if (frame.event !== "media" || !room.departureMark) relay.emit("message", data, isBinary);
  });
  socket.on("close", (...args) => {
    onClose(room);
    relay.emit("close", ...args);
  });
  socket.on("error", (error) => relay.emit("error", error));
  return relay;
}

export function createLiveConference({
  settings, domain, authToken, principalName, client, connectMedia, instruct, ownerJoined, ended, onFallback, onAgentDeparture, onConnected, onTranscriptionNotice, log, voice = twilioVoice,
}) {
  let current;
  const path = "/handoff/live";
  const base = "https://" + domain + path;
  const note = (event, room, info = {}) => log?.("[callwright] live_handoff." + event, JSON.stringify({ callSid: room.parent, ...info }));
  const signed = (req, protocols = ["https"]) => {
    const signature = req.headers["x-twilio-signature"];
    return typeof signature === "string" && protocols.some((protocol) => twilio.validateRequest(
      authToken, signature, protocol + "://" + domain + req.url, req.body || {},
    ));
  };

  function twiml(room, role) {
    const xml = new twilio.twiml.VoiceResponse();
    xml.dial(role === "caller" ? { action: base + "/done/" + room.id } : {}).conference({
      beep: "false", waitUrl: "", participantLabel: role, endConferenceOnExit: true,
      startConferenceOnEnter: true, maxParticipants: 3, statusCallback: base + "/events/" + room.id,
      statusCallbackMethod: "POST", statusCallbackEvent: ["join", "leave", "end", "announcement"],
    }, room.name);
    xml.hangup();
    return xml.toString();
  }

  function open(call) {
    if (current?.parent === call.callSid) return current.finished || current.fallingBack ? null : current;
    if (current && !current.finished && !current.fallingBack) return null;
    const id = randomUUID();
    const room = current = { id, parent: call.callSid, called: call.called, name: "callwright-live-" + id,
      streamClosed: Promise.withResolvers(),
    };
    room.connectTimeout = setTimeout(() => void fallback(room), 12_000).unref();
    return room;
  }

  function finish(room, timestamp) {
    if (room.finished || room.fallingBack) return;
    room.finished = true;
    clearTimeout(room.connectTimeout);
    clearTimeout(room.departureTimeout);
    ended?.(room, timestamp);
    room.socket?.close();
  }

  async function fallback(room) {
    if (room.finished || room.fallingBack || room.ownerJoinedAt) return;
    room.fallingBack = true;
    onFallback?.(room);
    clearTimeout(room.connectTimeout);
    room.socket?.close();
    try {
      await client().calls(room.parent).update({ url: "https://" + domain + "/twiml?live_handoff_fallback=1", method: "POST" });
      note("fallback_requested", room);
    } catch {
      room.fallingBack = false;
      note("fallback_failed", room);
      try { await client().calls(room.parent).update({ status: "completed" }); } catch { /* caller already left */ }
      finish(room, Date.now());
    }
  }

  async function addAgent(room) {
    room.agentRequested = true;
    try {
      await client().conferences(room.sid).participants.create({
        from: room.called, to: "app:" + settings.appSid, label: "agent", beep: "false",
        endConferenceOnExit: false, startConferenceOnEnter: true,
      });
    } catch (error) {
      note("agent_leg_failed", room, { status: error.status, code: error.code });
      await fallback(room);
    }
  }

  function joinOwner(room, params, at) {
    const attempt = room.attempt;
    if (!attempt || attempt.outcome || !attempt.warm.accepted ||
        attempt.warm.targetSid !== params.CallSid || room.ownerJoinedAt) return;
    room.ownerJoinedAt = at;
    if (attempt.warm.transcribe) voice.prepare(TRANSCRIPTION_NOTICE);
    note("owner_joined", room);
    room.finalSpeech = "";
    room.lastSpeech = Date.now();
    ownerJoined(room, at);
    room.departureTimeout = setTimeout(() => detach(room, false), 35_000).unref();
    if (room.socket?.readyState === room.socket?.OPEN && room.streamSid) {
      instruct(room.parent, "Call control: the owner has joined and both people can hear you. Introduce the caller to the owner once, in one short sentence, using facts the caller actually shared. Include one useful, non-sensitive detail if they gave one. Keep sensitive details private, and respect anything the caller asked to keep private. A hello or greeting is not a request to repeat the introduction. Answer a brief direct follow-up if asked; otherwise finish the introduction and hand the conversation over in the same turn. Say exactly: " +
        (attempt.warm.transcribe ? TRANSCRIPTION_NOTICE + " " : "") + "I'll let you two talk. Then stay silent.");
    }
  }

  function detach(room, played) {
    if (room.finished || room.agentDetached) return;
    room.agentDetached = true;
    clearTimeout(room.departureTimeout);
    // The mark comes back only after everything the assistant said has played.
    room.noticeSpoken = Boolean(played && room.attempt?.warm.transcribe &&
      NOTICE_THEN_GOODBYE.test(room.finalSpeech.replace(/\s+/g, " ")));
    note("agent_departed", room, { goodbye_played: played, notice_spoken: room.noticeSpoken });
    onAgentDeparture?.(room);
    // Only the agent's app leg gets Hangup. Its conference participant has
    // endConferenceOnExit=false, so the two phones stay connected.
    room.socket?.close();
  }

  // The assistant left without telling them. Twilio does, and transcription starts
  // when it reports that the notice ended.
  async function announceTranscription(room) {
    room.noticeUrl = base + "/notice/" + room.id;
    try {
      await client().conferences(room.sid).update({ announceUrl: room.noticeUrl, announceMethod: "POST" });
    } catch (error) {
      // The two people stay connected, without a transcript.
      note("transcription_notice_failed", room, { status: error.status, code: error.code });
    }
  }

  function mark(room, name) {
    if (room.departureMark && room.departureMark === name) detach(room, true);
  }

  function onModelEvent(room, event) {
    if (!room || room.fallingBack || room.finished) return false;
    if (event.type === "session.started") {
      room.ready = true;
      clearTimeout(room.connectTimeout);
    }
    if (event.type === "error" && !room.ready) void fallback(room);
    if (!room.ownerJoinedAt) return false;
    if (room.departureMark && ["session.output_audio.delta", "session.output_transcript.delta"].includes(event.type)) return true;
    if (event.type === "session.output_transcript.delta") {
      room.finalSpeech = (room.finalSpeech + (event.delta || "")).slice(-1200);
    }
    if (event.type === "session.output_audio.delta" && isSpeech(event.delta)) room.lastSpeech = Date.now();
    return false;
  }

  function tick(room, now, { lastCallerAt = 0, lastAgentAt = 0 } = {}) {
    if (!room || room.finished || room.fallingBack) return;
    const attempt = room.attempt;
    const warm = attempt?.warm;
    if (!room.ownerJoinedAt && warm && !attempt.outcome) {
      if (!warm.accepted && !warm.declined && !warm.targetEnded && warm.ringingAt != null &&
          room.socket?.readyState === room.socket?.OPEN && room.streamSid) {
        const lastActivity = Math.max(warm.ringingAt, warm.lastUpdateAt ?? 0, lastCallerAt, lastAgentAt);
        const first = warm.lastUpdateAt == null;
        if (now - lastActivity >= (first ? 350 : HANDOFF_WAIT_MS)) {
          const who = principalName?.trim() || "the person you asked for";
          const index = warm.waitUpdateIndex ?? 0;
          const line = first ? `I'll try ${who} now.` : handoffWaitLine(principalName, index);
          warm.lastUpdateAt = now;
          if (!first) warm.waitUpdateIndex = index + 1;
          instruct(room.parent, `Briefly say this in the caller's language: "${line}" The owner has not joined yet. Do not introduce anyone. Then wait for the caller or a handoff update.`);
        }
      }
      return true;
    }
    if (!room.ownerJoinedAt || room.agentDetached || room.departureMark ||
        !room.streamSid || room.socket?.readyState !== room.socket?.OPEN ||
        now - room.lastSpeech < TERMINAL_QUIET_MS ||
        !/\b(?:i['’]ll|i will) let you two talk[.!]?\s*$/i.test(room.finalSpeech)) return;
    room.departureMark = randomUUID();
    try {
      room.socket.send(JSON.stringify({ event: "mark", streamSid: room.streamSid, mark: { name: room.departureMark } }));
    } catch { detach(room, false); }
  }

  async function attach(fastify) {
    if (!fastify.hasDecorator("websocketServer")) await fastify.register(websocket);
    fastify.post(path + "/agent", (req, reply) => {
      if (!signed(req)) return reply.code(403).send();
      const room = current;
      const leg = req.body?.CallSid;
      if (!room?.agentRequested || room.finished || room.fallingBack || req.query?.key !== settings.routeKey ||
          !CALL_SID.test(leg || "") || (room.agentLeg && room.agentLeg !== leg)) return reply.code(404).send();
      room.agentLeg = leg;
      const xml = new twilio.twiml.VoiceResponse();
      xml.connect().stream({ url: "wss://" + domain + path + "/audio/" + room.id });
      xml.hangup();
      return reply.type("text/xml").send(xml.toString());
    });

    fastify.get(path + "/audio/:id", { websocket: true }, (socket, req) => {
      const room = current;
      if (!signed(req, ["wss", "https"]) || !room?.agentLeg || room.finished || room.fallingBack ||
          room.socket || req.params.id !== room.id) { socket.close(1008); return; }
      room.socket = socket;
      connectMedia(mediaAsCaller(socket, room, (closed) => {
        if (closed.ownerJoinedAt) {
          if (!closed.finished && !closed.agentDetached) detach(closed, false);
        } else if (!closed.finished && !closed.fallingBack) {
          void fallback(closed);
        }
      }, mark));
    });

    fastify.post(path + "/:step/:id", (req, reply) => {
      if (!signed(req)) return reply.code(403).send();
      const room = current;
      if (!room || req.params.id !== room.id) return reply.code(404).send();
      const body = req.body || {};
      if (req.params.step === "done" && body.CallSid === room.parent) {
        finish(room, Date.now());
        return reply.type("text/xml").send("<Response><Hangup/></Response>");
      }
      if (req.params.step === "notice" && room.noticeUrl && !room.finished) {
        const xml = new twilio.twiml.VoiceResponse();
        xml.say(TRANSCRIPTION_NOTICE);
        room.notice = room.noticeRetried ? xml.toString() : voice.render(xml.toString());
        return reply.type("text/xml").send(room.notice);
      }
      if (req.params.step !== "events") return reply.code(404).send();
      const timestamp = Date.parse(body.Timestamp) || Date.now();
      if (room.finished || room.fallingBack || !CONF_SID.test(body.ConferenceSid || "") ||
          (room.sid && room.sid !== body.ConferenceSid)) return reply.code(204).send();
      if (body.StatusCallbackEvent === "participant-join") {
        if (body.ParticipantLabel === "caller" && body.CallSid === room.parent && !room.agentRequested) {
          room.sid = body.ConferenceSid;
          void addAgent(room);
        } else if (room.sid && body.ParticipantLabel === "owner") {
          joinOwner(room, body, timestamp);
        }
      } else if (body.StatusCallbackEvent === "participant-leave" && room.sid && room.ownerJoinedAt &&
          body.ParticipantLabel === "agent" && !room.agentLeft) {
        // The conference participant and the TwiML app's stream are different legs.
        room.agentLeft = true;
        onConnected?.(room, room.attempt.warm.targetSid);
        if (room.noticeSpoken) onTranscriptionNotice?.(room);
        else if (room.attempt.warm.transcribe) void announceTranscription(room);
      } else if (body.StatusCallbackEvent === "announcement-end" && room.noticeUrl && !room.noticePlayed) {
        if (!room.notice || !voice.fetched(room.notice)) {   // Twilio never got it, so nobody heard it
          note("transcription_notice_unheard", room, { retrying: !room.noticeRetried });
          if (!room.noticeRetried) {
            room.noticeRetried = true;
            void announceTranscription(room);
          }
          return reply.code(204).send();
        }
        room.noticePlayed = true;
        onTranscriptionNotice?.(room);
      } else if (body.StatusCallbackEvent === "announcement-fail" && room.noticeUrl) {
        note("transcription_notice_failed", room, { reason: body.ReasonAnnouncementFailed });
      } else if (body.StatusCallbackEvent === "conference-end" && room.sid) {
        finish(room, timestamp);
      }
      return reply.code(204).send();
    });
  }

  return { attach, open, callerTwiml: (room) => twiml(room, "caller"), ownerTwiml: (room) => twiml(room, "owner"),
    finish, onModelEvent, tick };
}
