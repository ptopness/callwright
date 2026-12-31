import { randomUUID } from "node:crypto";
import twilio from "twilio";
import { judgeNumbers, readNumbers } from "./redact.mjs";
import { mayReadNote, privateNote, pendingNote, saveCall } from "./store.mjs";
import { isCanonicalE164 } from "./sms-allowlist.mjs";

const LIMIT = 600;
const terminal = new Set(["completed", "failed", "busy", "no-answer", "canceled"]);
const hangup = "<Response><Hangup/></Response>";

// Sequences are ordered within a track. A late final on one track can precede
// a partial on the other. Use the shared audio clock for cross-track ordering.
function receive(session, event) {
  const track = event.Track;
  if (!["inbound_track", "outbound_track"].includes(track)) return;
  const seq = Number(event.SequenceId);
  if (!Number.isSafeInteger(seq) || session.finals.has(seq)) return;
  let data;
  try {
    data = JSON.parse(event.TranscriptionData);
  } catch { return; }
  if (typeof data?.transcript !== "string") return;
  let at = Date.parse(event.Timestamp);
  try {
    const timing = JSON.parse(event.TranscriptionProviderData || "{}");
    const start = timing?.ProviderData?.start;
    const origin = Date.parse(timing?.ProviderConnectTime);
    if (Number.isFinite(start)) at = (Number.isFinite(origin) ? origin : session.origin) + start * 1000;
  } catch { /* Missing optional timing must not drop a sentence. */ }
  const previous = session.latest.get(track) ?? -1;
  const final = String(event.Final) === "true";
  if (!final && seq <= previous) return;
  const line = {
    seq, at: Number.isFinite(at) ? at : Date.now(), mine: track === "inbound_track",
    speaker: track === "inbound_track" ? session.ownerLabel : session.record.party,
    text: data.transcript.trim(),
  };
  if (seq >= previous) {
    session.latest.set(track, seq);
    if (final) session.partial.delete(track);
    else session.partial.set(track, line);
  }
  if (final && line.text) session.finals.set(seq, line);
}

function ordered(session, live) {
  return [...[...session.finals.values()].map(line => ({ ...line, key: line.seq })), ...(live ? session.partial.values() : [])]
    .sort((a, b) => a.at - b.at || a.seq - b.seq);
}

// Everything saved or shown comes from here, so a number that is not cleared
// exists only in memory during the call.
function lines(session, live, decisions = session.decisions) {
  const all = ordered(session, live);
  const { texts } = readNumbers(all, decisions);
  return all.map(({ speaker }, i) => ({ speaker, text: texts[i] }));
}

function snapshot(r, transcript = r.transcript) {
  return {
    call_id: r.callSid, notetaker: true, party: r.party, status: r.finalStatus,
    ...(r.attached && { attached: true, can_start: !r.placedBy && !r.endedAt }),
    ...(r.numberCheck && { number_check: r.numberCheck }),
    transcription: r.transcription, discarded: r.discarded, interrupted: r.interrupted,
    transcript: r.discarded ? [] : transcript,
  };
}

export function createNotetaker({ app, config, getClient, busy, judge = judgeNumbers, retryMs = [2000, 8000] }) {
  const { authToken, publicDomain, callerIdOptions = [] } = config.twilio;
  const owner = config.handoffTarget;
  if (!authToken || !publicDomain || !isCanonicalE164(owner) || callerIdOptions.includes(owner)) return null;
  let current;
  const closing = new Map();
  const attached = new Set();
  const endpoint = (s, step) => "https://" + publicDomain + "/notes/" + s.token + "/" + step;

  function session(record) {
    return {
      record, token: record.route, bound: Promise.withResolvers(),
      ownerLabel: config.principalName || "Owner", finals: new Map(), partial: new Map(), latest: new Map(), decisions: new Map(),
    };
  }

  // Only call metadata is durable during a call. Restore the signed route and
  // stop handle after a restart, never infer that the surviving text is complete.
  const prior = pendingNote();
  if (prior) {
    const remaining = Date.parse(prior.startedAt) + (LIMIT + 60) * 1000 - Date.now();
    const s = current = session(prior);
    s.bound.resolve();
    s.dialed = !prior.attached && prior.attempts.length > 1;
    s.answered = s.dialed;
    s.connected = s.started = prior.finalStatus === "connected";
    s.stopped = prior.transcription === "stopped";
    s.tid = prior.transcriptionSid;
    s.origin = prior.origin;
    prior.interrupted = true;
    if (prior.attached) {
      attached.add(prior.callSid);
      void checkOwner(s);
    } else if (remaining <= 0) end(s);
    else s.timer = setTimeout(() => end(s), remaining).unref();
    if (prior.discarded && !s.stopped && current === s) void stopStream(s);
  }

  // Attached calls can outlive the direct dial limit. After a restart the
  // conference controller may no longer have its original callback state.
  async function checkOwner(s) {
    try {
      const leg = await getClient().calls(s.record.ownerSid).fetch();
      if (s === current && terminal.has(leg.status)) return detach(s.record.callSid);
    } catch { /* A temporary carrier failure does not imply disconnect. */ }
    if (s === current) s.timer = setTimeout(() => checkOwner(s), 60000).unref();
  }

  function detach(id) {
    if (!current?.record.attached || current.record.callSid !== id) return;
    clearTimeout(current.timer);
    if (!current.started) current = null;
    else end(current);
  }

  // While someone reads the transcript, let the model clear numbers as the call
  // goes on. Later words can change what a number is, so each check judges all of
  // them again. The full conversation is sent, so checks get rarer as it grows.
  function checkLive(s) {
    if (s !== current || s.checking || s.record.discarded || Date.now() < (s.nextCheck || 0)) return;
    const all = ordered(s, false);
    if (all.length === s.checkedLines || !readNumbers(all).undecided.length) return;
    s.checking = true;
    judge(all, { live: true, model: config.models?.analysis }).then(decided => {
      if (s.finishing) return;
      s.decisions = decided;
      s.checkedLines = all.length;
    }, () => { /* Numbers stay as they were. The next read tries again. */ }).finally(() => {
      s.checking = false;
      s.nextCheck = Date.now() + Math.max(5000, all.length * 100);
    });
  }

  // The whole call is judged once more at the end. What the live view cleared
  // does not count, because the end of the call can change what a number was.
  async function checkAll(s) {
    const all = ordered(s, false);
    for (let attempt = 0; !s.record.discarded; attempt++) {
      try {
        s.decisions = await judge(all, { model: config.models?.analysis });
        return "done";
      } catch {
        if (attempt >= retryMs.length) break;
        await new Promise(resolve => setTimeout(resolve, retryMs[attempt]).unref());
      }
    }
    s.decisions = new Map();
    return "failed";
  }

  function finish(s) {
    if (s.finishing) return;
    s.finishing = true;
    clearTimeout(s.timer);
    const r = s.record;
    const complete = () => {
      closing.delete(s.token);
      r.finalStatus = "ended";
      delete r.route;
      delete r.transcriptionSid;
      if (r.transcription !== "failed") r.transcription = "stopped";
      r.transcript = r.discarded ? [] : lines(s, false);
      saveCall(r);
      s.finals.clear();
    };
    s.partial.clear();
    if (r.discarded || !readNumbers(ordered(s, false)).undecided.length) return complete();
    closing.set(s.token, s);
    r.finalStatus = "wrapping_up";
    saveSafe(s);
    void checkAll(s).then(result => {
      if (!r.discarded) r.numberCheck = result;
      complete();
    }).catch(() => console.log("[callwright] notes could not be saved"));
  }

  // A restart before the final check ends leaves this copy, with every number hidden.
  function saveSafe(s) {
    const transcript = lines(s, false, new Map());
    saveCall({ ...s.record, finalStatus: "ended", transcription: "stopped", transcript,
      ...(readNumbers(ordered(s, false)).undecided.length && { numberCheck: "failed" }) });
  }

  function end(s) {
    if (s !== current) return;
    current = null;
    clearTimeout(s.timer);
    s.record.endedAt = new Date().toISOString();
    if (!s.started || s.stopped || s.record.discarded) return finish(s);
    // The parent completion webhook can beat the last sentence.
    closing.set(s.token, s);
    s.record.finalStatus = "wrapping_up";
    saveSafe(s);
    s.timer = setTimeout(() => finish(s), 5000).unref();
  }

  async function stopStream(s) {
    const r = s.record;
    if (s.stopped || !s.started || r.endedAt) {
      r.transcription = "stopped";
    } else if (!s.tid) {
      r.transcription = s.creating ? "stopping" : "stop_failed";
    } else if (!s.stopping) {
      s.stopping = true;
      try {
        const result = await getClient().calls(r.ownerSid || r.callSid).transcriptions(s.tid).update({ status: "stopped" });
        if (result.status === "stopped") s.stopped = true;
      } catch { /* Let the initiating client retry without restoring any text. */ }
      s.stopping = false;
      r.transcription = s.stopped || r.endedAt ? "stopped" : "stop_failed";
    }
  }

  async function connected(s, body) {
    const r = s.record;
    if (!s.dialed || body.ParentCallSid !== r.callSid || body.CallStatus !== "in-progress" || s.connected) return;
    s.connected = true;
    r.finalStatus = "connected";
    return startStream(s);
  }

  async function startStream(s) {
    const r = s.record;
    if (r.discarded) { saveCall(r); return; }
    s.started = true;
    s.creating = true;
    r.origin = s.origin = Date.now();
    r.transcription = "starting";
    saveCall(r);
    try {
      const tx = await getClient().calls(r.ownerSid || r.callSid).transcriptions.create({
        name: "notetaker", track: "both_tracks", partialResults: true, enableProviderData: true,
        transcriptionEngine: "deepgram", languageCode: "en-US", statusCallbackUrl: endpoint(s, "speech"),
      });
      s.tid = tx.sid;
      if (!r.endedAt) r.transcriptionSid = tx.sid;
      if (r.discarded) await stopStream(s);
      else if (!s.stopped && !r.endedAt && r.transcription === "starting") r.transcription = "active";
    } catch {
      if (!s.stopped && !r.endedAt) r.transcription = r.discarded ? "stop_failed" : "failed";
    } finally {
      s.creating = false;
      if (!r.endedAt) saveCall(r);
    }
  }

  function speech(s, body) {
    const r = s.record;
    if (!s.started || s.stopped || s.finishing || (s.tid && body.TranscriptionSid !== s.tid)) return;
    const learnedSid = !s.tid && body.TranscriptionSid;
    if (learnedSid) {
      s.tid = r.transcriptionSid = body.TranscriptionSid;
      saveCall(r);
    }
    const type = body.TranscriptionEvent;
    if (type === "transcription-stopped") {
      s.stopped = true;
      r.transcription = "stopped";
      s.partial.clear();
      if (closing.has(s.token)) finish(s);
    } else if (r.discarded) {
      if (learnedSid || type === "transcription-started") return stopStream(s);
    } else {
      if (type === "transcription-error") r.transcription = "failed";
      if (type === "transcription-started" || type === "transcription-content") r.transcription = "active";
      if (type === "transcription-content") receive(s, body);
    }
  }

  app.post("/notes/:token/:step", async (req, reply) => {
    const sig = req.headers["x-twilio-signature"];
    const body = req.body ?? {};
    if (typeof sig !== "string" || !twilio.validateRequest(authToken, sig, "https://" + publicDomain + req.url, body))
      return reply.code(403).send();
    const { token, step } = req.params;
    const s = current?.token === token ? current : closing.get(token);
    if (!s) return reply.code(404).send();
    // Twilio may deliver an answer before its create response reaches us.
    await s.bound.promise;
    const r = s.record;
    if (r.attached && step !== "speech") return reply.code(404).send();
    if (!r.callSid || (step !== "leg" && body.CallSid !== (r.ownerSid || r.callSid))) return reply.code(404).send();
    if (step === "owner") {
      reply.type("text/xml");
      if (s !== current || s.answered) return reply.send(hangup);
      s.answered = true;
      if (body.AnsweredBy !== "human") return reply.send(hangup);
      s.dialed = true;
      r.attempts.push({ to: r.to, startedAt: new Date().toISOString() });
      saveCall(r);
      const xml = new twilio.twiml.VoiceResponse();
      xml.dial({ callerId: r.from, timeout: 25, timeLimit: LIMIT, record: "do-not-record" })
        .number({ statusCallback: endpoint(s, "leg"), statusCallbackEvent: ["answered"] }, r.to);
      xml.hangup();
      return reply.send(xml.toString());
    }
    if (step === "leg" && s === current) await connected(s, body);
    if (step === "speech") await speech(s, body);
    if (step === "end" && terminal.has(body.CallStatus)) end(s);
    return reply.code(204).send();
  });

  function lookup(id, client) {
    const s = !id || id === current?.record.callSid ? current :
      [...closing.values()].find(item => item.record.callSid === id);
    if (!s || !client) return null;
    return (s.record.placedBy ? mayReadNote(s.record, client) : s.eligible?.includes(client)) ? s : null;
  }

  return {
    owner,
    busy: () => !!current,
    // An ended call still waiting for its last sentences.
    saving: () => closing.size > 0,
    // An existing bridge owns the phone legs. Never create or redirect a call here.
    attach({ callSid, ownerSid, party, direction, client }) {
      if (current || !callSid || !ownerSid || attached.has(callSid)) return;
      const eligible = direction === "inbound" ? config.notesClients : client ? [client] : [];
      if (!eligible?.length) return;
      attached.add(callSid);
      if (attached.size > 200) attached.delete(attached.values().next().value);
      const s = current = session({
        attached: true, notetaker: true, callSid, ownerSid, party, direction,
        route: randomUUID(), startedAt: new Date().toISOString(), finalStatus: "connected",
        transcription: "off", discarded: false, transcript: [],
      });
      s.eligible = eligible;
      s.timer = setTimeout(() => checkOwner(s), (LIMIT + 60) * 1000).unref();
      s.connected = true;
      s.bound.resolve();
    },
    detach,
    // The owner chose a transcript by pressing 3. No assistant asked for it, so
    // every assistant that could have started these notes may read them.
    async startForOwner(id) {
      const s = current;
      if (!s?.record.attached || s.record.callSid !== id || s.started || s.record.discarded) return;
      s.record.placedBy = s.eligible[0];
      s.record.readers = s.eligible;
      await startStream(s);
    },
    async activate(id, client) {
      const s = id && lookup(id, client);
      if (!s || s !== current || !s.record.attached || s.record.discarded) throw Error("No eligible handoff");
      if (!s.started) {
        s.record.placedBy = client;
        await startStream(s);
      }
      return snapshot(s.record, lines(s, true));
    },
    async start({ to, from, party, client }) {
      if (current || busy()) throw Error("Call in progress");
      const startedAt = new Date().toISOString();
      const record = {
        direction: "outbound", notetaker: true, placedBy: client, to, from, party, startedAt,
        attempts: [{ to: owner, startedAt }], finalStatus: "ringing", transcription: "waiting",
        transcript: [], discarded: false, route: randomUUID(),
      };
      const s = current = session(record);
      try {
        const call = await getClient().calls.create({
          to: owner, from, url: endpoint(s, "owner"), statusCallback: endpoint(s, "end"),
          statusCallbackEvent: ["completed"], machineDetection: "Enable", machineDetectionTimeout: 8,
          timeout: 22, timeLimit: LIMIT, record: false,
        });
        record.callSid = call.sid;
        s.timer = setTimeout(() => end(s), (LIMIT + 60) * 1000).unref();
        saveCall(record);
        return { call_id: call.sid };
      } catch (err) {
        current = null;
        throw err;
      } finally { s.bound.resolve(); }
    },
    // `watching` means that someone gets the transcript, not only the status.
    read(id, client, { watching = false } = {}) {
      const s = lookup(id, client);
      if (s) {
        if (watching) checkLive(s);
        return snapshot(s.record, lines(s, true));
      }
      const r = id && privateNote(id, client);
      return r?.notetaker ? snapshot(r) : null;
    },
    async stop(id, client) {
      const s = id && lookup(id, client);
      const r = s?.record ?? (id && privateNote(id, client));
      if (!r?.notetaker || !r.placedBy) throw Error("Unknown notetaker call");
      r.discarded = true;
      r.transcript = [];
      if (s) {
        s.finals.clear();
        s.partial.clear();
        r.transcription = "stopping";
        saveCall(r);
        await stopStream(s);
      } else if (r.endedAt) r.transcription = "stopped";
      saveCall(r);
      return snapshot(r);
    },
  };
}
