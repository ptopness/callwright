import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import websocket from "@fastify/websocket";
import twilio from "twilio";
import { isSpeech, mixMulaw } from "./audio.mjs";
import { TRANSCRIPTION_NOTICE } from "./handoff-brief.mjs";
import { twilioVoice } from "./voice-clips.mjs";
import { callerBridgeLine, HANDOFF_WAIT_MS, handoffWaitLine } from "./handoff.mjs";

const CALL_SID = /^CA[0-9a-f]{32}$/i;
const CONF_SID = /^CF[0-9a-f]{32}$/i;
const APP_SID = /^AP[0-9a-f]{32}$/i;
const TERMINAL_QUIET_MS = 700;
const RELEASE_QUIET_MS = 300;
// An introduction that did not end as scripted is over after this long a silence.
const UNSURE_QUIET_MS = 1500;
// An introduction takes about 6 seconds. After this, Twilio gives the notice instead.
const INTRODUCTION_LIMIT_MS = 15_000;
// The introduction ends on the notice. One that was cut short does not match.
const SPOKEN_NOTICE = /\bon this transcribed call\b/i;
const NAMED_BOTH = /\bon the line\b.*\bthis is\b/is;

export function liveConferenceSettings(appSid, routeKey) {
  return APP_SID.test(appSid || "") && /^[0-9a-f]{32}$/i.test(routeKey || "") ? { appSid, routeKey } : null;
}

// One media stream for the SDK while the phone line behind it changes. An outgoing
// call starts on its own stream. When the owner joins, the assistant moves to a
// conference stream and keeps the same voice session. After moveTo(), it stays on the
// old stream until Twilio ends that stream, so nothing said in between is lost.
export function switchableMedia(first) {
  const media = new EventEmitter();
  let current, pending, release = () => {};
  const ending = (data) => { try { return JSON.parse(data.toString()).event === "stop"; } catch { return false; } };
  function use(socket) {
    release();
    current = socket;
    const handlers = {
      message: (...args) => pending && ending(args[0]) ? media.arrive() : media.emit("message", ...args),
      close: (...args) => pending ? media.arrive() : media.emit("close", ...args),
      error: (...args) => media.emit("error", ...args),
    };
    for (const [type, handler] of Object.entries(handlers)) socket.on(type, handler);
    release = () => {
      for (const [type, handler] of Object.entries(handlers)) socket.off(type, handler);
      socket.on("error", () => {});   // a socket left behind must not crash the app
    };
  }
  media.moveTo = (socket, moved) => { pending = { socket, moved }; };
  media.stay = () => { pending = null; };
  media.arrive = () => {
    if (!pending) return;
    const { socket, moved } = pending;
    pending = null;
    use(socket);
    moved();
    if (socket.readyState !== socket.OPEN) media.emit("close");   // it closed while it was waiting
  };
  for (const key of ["OPEN", "readyState"]) Object.defineProperty(media, key, { get: () => current[key] });
  for (const method of ["close", "terminate"]) media[method] = (...args) => current[method](...args);
  media.send = (...args) => { media.emit("sent", args[0]); return current.send(...args); };
  Object.defineProperty(media, "socket", { get: () => current });
  use(first);
  return media;
}

// Lets the owner hear the call before they are in it. Both voices go to their conference
// through the assistant's stream there. Nothing goes the other way. The other person's
// frames keep time: Twilio plays what the assistant sends at the same pace. It follows the
// call from the start, so it knows what is still waiting to be played.
export function listenIn(media) {
  let speech = Buffer.alloc(0), room, streamSid;
  const parse = (data) => { try { return JSON.parse(data.toString()); } catch { return {}; } };
  const heard = (data) => {
    const frame = parse(data);
    if (frame.event !== "media" || !frame.media?.payload) return;
    const voice = Buffer.from(frame.media.payload, "base64");
    const playing = speech;
    speech = speech.subarray(voice.length);
    if (!room || room.readyState !== room.OPEN) return;
    const payload = Buffer.from(mixMulaw(voice, playing)).toString("base64");
    try { room.send(JSON.stringify({ event: "media", streamSid, media: { payload } })); } catch { /* it just closed */ }
  };
  const sent = (data) => {
    const frame = parse(data);
    if (frame.event === "clear") speech = Buffer.alloc(0);
    if (frame.event === "media") speech = Buffer.concat([speech, Buffer.from(frame.media?.payload || "", "base64")]);
  };
  media.on("message", heard);
  media.on("sent", sent);
  return {
    start(socket, sid) { room = socket; streamSid = sid; },
    pause() { room = null; },
    stop() { room = null; media.off("message", heard); media.off("sent", sent); },
  };
}

function mediaAsCaller(socket, room, onClose, onMark) {
  const relay = new EventEmitter();
  for (const key of ["OPEN", "readyState"]) Object.defineProperty(relay, key, { get: () => socket[key] });
  for (const method of ["send", "close", "terminate"]) relay[method] = socket[method].bind(socket);
  if (room.outgoing) relay.on("error", () => {});   // nobody listens until the assistant moves over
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
      if (room.outgoing) { room.arrived.resolve(relay); return; }   // its session is already running
      relay.emit("message", Buffer.from(JSON.stringify(frame)), isBinary);
      return;
    }
    if (frame.streamSid !== room.streamSid || frame.event === "start") return;
    if (frame.event === "mark") onMark(room, frame.mark?.name);
    // Once the owner is in, the assistant only introduces two people and leaves. It hears
    // silence, so a voice can't cut that off. On an outgoing call the owner is here first, and
    // it must not take them for the person it was talking to.
    if (frame.event === "media" && (room.outgoing || room.ownerJoinedAt)) {
      frame.media.payload = Buffer.alloc(Buffer.from(frame.media.payload || "", "base64").length, 0xff).toString("base64");
      data = Buffer.from(JSON.stringify(frame));
    }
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

  // An outgoing call: the owner has picked up and the other person is still on the
  // assistant's own stream. Bring the assistant into the owner's conference, often before
  // the owner. Resolves to its new stream, or null when it cannot come, and then the two
  // are connected without it.
  async function bringAssistant({ parent, called, name, statusUrl, waitMs = 5000 }) {
    if (current && !current.finished && !current.fallingBack) return null;
    const room = current = { id: randomUUID(), parent, called, name, statusUrl, outgoing: true, ready: true,
      arrived: Promise.withResolvers(), streamClosed: Promise.withResolvers() };
    const timer = setTimeout(() => room.arrived.resolve(null), waitMs);
    void addAgent(room);
    const media = await room.arrived.promise;
    clearTimeout(timer);
    if (media && !room.finished) return { room, media };
    note("assistant_unavailable", room);
    finish(room, Date.now());
    return null;
  }

  function finish(room, timestamp) {
    if (room.finished || room.fallingBack) return;
    room.finished = true;
    if (room.outgoing) {
      room.arrived.resolve(null);
      clearTimeout(room.departureTimeout);
      introduced(room);
      if (room.socket) room.socket.close();
      else cancelAgent(room);
      return;
    }
    clearTimeout(room.connectTimeout);
    clearTimeout(room.departureTimeout);
    ended?.(room, timestamp);
    room.socket?.close();
  }

  async function fallback(room) {
    if (room.outgoing) return room.arrived.resolve(null);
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
      const participant = await client().conferences(room.sid || room.name).participants.create({
        from: room.called, to: "app:" + settings.appSid, label: "agent", beep: "false",
        endConferenceOnExit: false, startConferenceOnEnter: true,
        // Whoever joins first sets these for the whole conference.
        ...(room.statusUrl && { waitUrl: "", conferenceStatusCallback: room.statusUrl, conferenceStatusCallbackMethod: "POST",
          conferenceStatusCallbackEvent: ["join", "leave", "end", "announcement"] }),
      });
      room.participantSid = participant?.callSid;
      if (room.finished && !room.socket) cancelAgent(room);
    } catch (error) {
      note("agent_leg_failed", room, { status: error.status, code: error.code });
      await fallback(room);
    }
  }

  // An outgoing call went on without the assistant, so its line must not arrive later.
  function cancelAgent(room) {
    if (!room.outgoing || !room.participantSid) return;
    const sid = room.participantSid;
    room.participantSid = null;
    void (async () => client().calls(sid).update({ status: "completed" }))().catch(() => note("agent_cancel_failed", room));
  }

  function joinOwner(room, params, at) {
    const attempt = room.attempt;
    if (!attempt || attempt.outcome || !attempt.warm.accepted ||
        attempt.warm.targetSid !== params.CallSid || room.ownerJoinedAt) return;
    ownerJoined(room, at);
    introduce(room, at, { ownerSid: params.CallSid, transcribe: attempt.warm.transcribe });
  }

  // Both people are in the conference with the assistant. It introduces them and leaves.
  // Incoming and outgoing calls share this. Only who is introduced to whom differs.
  function introduce(room, at, { ownerSid, transcribe, ownerName, onIntroduced } = {}) {
    if (room.finished) return onIntroduced?.();
    if (room.ownerJoinedAt) return;
    room.ownerJoinedAt = at;
    room.ownerSid = ownerSid;
    room.transcribe = transcribe;
    if (transcribe) voice.prepare(TRANSCRIPTION_NOTICE);
    note("owner_joined", room);
    room.finalSpeech = "";
    room.lastSpeech = Date.now();
    room.onIntroduced = onIntroduced;
    if (room.agentGone) {   // its line dropped while the other person was being moved
      room.agentDetached = true;
      return agentLeft(room);
    }
    const name = room.outgoing ? ownerName : principalName;
    const other = room.outgoing ? "the person you called" : "the caller";
    // One script. Given as separate sentences to two people, it paused between them.
    const introduction = `Call control: ${name || "the owner"} has joined, and both people can hear you now. The wait is over. Say this now as one continuous turn, with no pause between the sentences: ` +
      `"${callerBridgeLine(name || (room.outgoing && "the person I'm calling for"))} ${name ? `${name}, t` : "T"}his is [${other}]${transcribe ? " on this transcribed call" : ""}." ` +
      `Replace the brackets with who they are, using only facts from this call. ` + (room.outgoing
        ? `If they gave their name, say it with their desk or business, such as "Sam from the front desk". If they gave no name, say only the desk or business, such as "the front desk". `
        : `If they gave their name or the reason for the call, say both briefly, such as "Sam, calling about Tuesday's appointment,". `) +
      `If they asked you something you have not answered yet, answer it in one short sentence before you start. ` +
      `Do not wait for a reply, thank them again, ask for anyone, or ask them to hold. Keep sensitive details private, and respect anything ${other} asked to keep private. Then stay silent. You leave the call.`;
    room.departureTimeout = setTimeout(() => detach(room, false), INTRODUCTION_LIMIT_MS).unref();
    if (room.socket?.readyState === room.socket?.OPEN && room.streamSid) {
      instruct(room.parent, introduction);
    }
  }

  // Both people have been introduced, or nobody is left to do it.
  function introduced(room) {
    const onIntroduced = room.onIntroduced;
    room.onIntroduced = null;
    onIntroduced?.();
  }

  function agentLeft(room) {
    introduced(room);
    room.agentLeft = true;
    onConnected?.(room, room.ownerSid);
    if (room.noticeSpoken) onTranscriptionNotice?.(room);
    else if (room.transcribe) void announceTranscription(room);
  }

  function detach(room, played) {
    if (room.finished || room.agentDetached) return;
    room.agentDetached = true;
    clearTimeout(room.departureTimeout);
    // The mark comes back only after everything the assistant said has played.
    room.noticeSpoken = Boolean(played && room.transcribe &&
      SPOKEN_NOTICE.test(room.finalSpeech.replace(/\s+/g, " ")));
    note("agent_departed", room, { goodbye_played: played, notice_spoken: room.noticeSpoken });
    onAgentDeparture?.(room);
    introduced(room);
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
    if (room.introducedMark && room.introducedMark === name) introduced(room);
    if (room.departureMark && room.departureMark === name) detach(room, true);
  }

  // The owner is heard once the introduction is over, so it reaches both people whole. Its
  // text can come before its sound. Wait for the sound to stop, then for it to have played.
  function releaseOwner(room) {
    if (!room.onIntroduced) return;
    if (Date.now() - room.lastSpeech < RELEASE_QUIET_MS) {
      room.introducedCheck = setTimeout(() => releaseOwner(room), 50).unref();
      return;
    }
    room.introducedMark = randomUUID();
    try {
      room.socket.send(JSON.stringify({ event: "mark", streamSid: room.streamSid, mark: { name: room.introducedMark } }));
    } catch { introduced(room); }
  }

  function onModelEvent(room, event) {
    if (!room || room.fallingBack || room.finished) return false;
    if (event.type === "session.started") {
      room.ready = true;
      clearTimeout(room.connectTimeout);
    }
    if (event.type === "error" && !room.ready) void fallback(room);
    if (!room.ownerJoinedAt) return false;
    if (room.departureMark && event.type === "session.output_audio.delta" && isSpeech(event.delta)) {
      room.departureMark = null;   // the text came first, and this is still the introduction
    }
    if (room.departureMark && ["session.output_audio.delta", "session.output_transcript.delta"].includes(event.type)) return true;
    if (event.type === "session.output_transcript.delta") {
      room.finalSpeech = (room.finalSpeech + (event.delta || "")).slice(-1200);
      room.lastSpeech = Date.now();   // its sound may still be on the way
      if (room.onIntroduced && !room.introducedCheck &&
          (room.transcribe ? SPOKEN_NOTICE : /\bon the line\b.*\bthis is\b[^.!?]+[.!?]/is).test(room.finalSpeech)) {
        room.introducedCheck = setTimeout(() => releaseOwner(room), 100).unref();
      }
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
        now - room.lastSpeech < (SPOKEN_NOTICE.test(room.finalSpeech) ? TERMINAL_QUIET_MS : UNSURE_QUIET_MS) ||
        !NAMED_BOTH.test(room.finalSpeech)) return;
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
      const media = mediaAsCaller(socket, room, (closed) => {
        if (closed.ownerJoinedAt) {
          if (!closed.finished && !closed.agentDetached) detach(closed, false);
        } else if (!closed.finished && !closed.fallingBack) {
          void fallback(closed);
        }
      }, mark);
      if (!room.outgoing) connectMedia(media);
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
      onRoomEvent(room, body);
      return reply.code(204).send();
    });
  }

  function onRoomEvent(room, body) {
    const timestamp = Date.parse(body.Timestamp) || Date.now();
    if (room.finished || room.fallingBack || !CONF_SID.test(body.ConferenceSid || "") ||
        (room.sid && room.sid !== body.ConferenceSid)) return;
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
      agentLeft(room);
    } else if (room.outgoing && body.StatusCallbackEvent === "participant-leave" && body.ParticipantLabel === "agent" && !room.ownerJoinedAt) {
      room.agentGone = true;
    } else if (body.StatusCallbackEvent === "announcement-end" && room.noticeUrl && !room.noticePlayed) {
      if (!room.notice || !voice.fetched(room.notice)) {   // Twilio never got it, so nobody heard it
        note("transcription_notice_unheard", room, { retrying: !room.noticeRetried });
        if (!room.noticeRetried) {
          room.noticeRetried = true;
          void announceTranscription(room);
        }
        return;
      }
      room.noticePlayed = true;
      onTranscriptionNotice?.(room);
    } else if (body.StatusCallbackEvent === "announcement-fail" && room.noticeUrl) {
      note("transcription_notice_failed", room, { reason: body.ReasonAnnouncementFailed });
    } else if (body.StatusCallbackEvent === "conference-end" && room.sid) {
      finish(room, timestamp);
    }
  }

  // Before the assistant changes over, its place already gets conference events.
  const outgoingRoom = (callSid) => current?.outgoing && current.parent === callSid && !current.finished ? current : null;

  return { attach, open, bringAssistant, outgoingRoom, introduce, onRoomEvent, callerTwiml: (room) => twiml(room, "caller"), ownerTwiml: (room) => twiml(room, "owner"),
    finish, onModelEvent, tick };
}
