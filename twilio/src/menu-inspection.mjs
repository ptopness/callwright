import { sendKeypadFrame } from "./keypad-action.mjs";
import { announcedKeys, automaticRouteId, matchesInspectionPin, menuText } from "./phone-menu.mjs";

export const MENU_INSPECT_INSTRUCTIONS =
  "Listen silently. When Callwright authorizes a reply, say only 'Hi, I’m an AI assistant. Sorry to bother you.' and then end the call.";
export const MENU_NAVIGATE_INSTRUCTIONS = "Listen silently. Callwright handles keypad choices and ends the call.";
export const MENU_WRONG_NUMBER_INSTRUCTIONS = "Listen silently. When Callwright confirms a person has answered, say only: Sorry, wrong number. Then call end_call. Do not ask questions, introduce yourself, or leave a message.";
export const MENU_INQUIRY_INSTRUCTIONS =
  "Listen silently until Callwright says a live person answered or confirms voicemail is recording. Then follow the call brief and its disclosure rules.";

const QUIET_MS = 1700;
const INSPECT_TIMEOUT_MS = 60000;
const NAVIGATION_TIMEOUT_MS = 210000;
const MAX_NAVIGATION_ACTIONS = 8;
const INCOMPLETE_KEY = /\b(?:press|dial|push|pulse|presione|marque|oprima|drücken sie|wählen sie)\s*[….,:]*$/i;
const VOICEMAIL_INVITE = /\b(?:leave|record)\b.{0,50}\bmessage\b|\bafter (?:the )?(?:tone|beep)\b|\bdeje (?:su |un )?mensaje\b|\bnach dem (?:signalton|piepton)\b/i;

// A menu can mention a mailbox before routing. Require a direct invitation
// in the new announcement, never just the carrier's machine classification.
function reachedVoicemail(text) {
  if (announcedKeys(text).length || /\b(?:not|never|don t|cannot|can t|unable|no deje|nicht|keine)\b/i.test(text)) return false;
  return /\b(?<!to )(?:leave|record) (?:your|a) message\b|\bdeje (?:su |un )?mensaje\b|\bhinterlassen sie (?:eine |ihre )?nachricht\b/i.test(text);
}

export function createMenuInspection({ call, isActive, onTone, onDecision, decide, objective, option, sequence, phoneNumber = false, mode = "inspect", pin, wrongNumber = false, onVoicemail }) {
  const inquiry = mode === "inquiry";
  const auto = mode === "auto";
  const navigate = mode === "navigate";
  const endReason = (suffix) => `hangup.${inquiry ? "phone_menu_inquiry" : "menu_inspection"}_${suffix}`;
  let latestAudio = 0;
  let latestText = 0;
  let revision = 0;
  let transcriptVersion = 0;
  let considered = 0;
  let pending;
  let attempts = 0;
  let enteredSequence = false;
  let ended;
  let spoken = "";
  const usedPrompts = new Set();
  const reviewed = new Set();
  let autoRequests = 0;
  let requestCount = 0;
  let quietUntil = 0;
  let greeting = "";
  let firstMenu = "";
  let humanAt = 0;
  let voicemail = false;
  let recordingReady = false;
  let voicemailGreeting = false;
  let transport;

  function speakToVoicemail() {
    if (!onVoicemail || !recordingReady || !voicemailGreeting || humanAt || voicemail || ended || !isActive()) return;
    voicemail = true;
    onVoicemail(transport.provider);
  }

  async function apply(result, quote, transcript) {
    // Automatic routing never delegates control of the conversation to the classifier.
    if (auto && result?.action !== "press" &&
        !(result?.action === "voicemail" && VOICEMAIL_INVITE.test(quote) && !announcedKeys(transcript).length)) return "wait";
    switch (result?.action) {
      case "press": {
        const keys = result.keys;
        if (!quote) return "ungrounded";
        if (typeof keys !== "string" || !keys.length || [...keys].some((key) => !"0123456789*#".includes(key))) return "invalid_key";
        if (navigate && keys.length === 1 && "0*#".includes(keys)) return "restricted_key";
        if (keys.length > 1 && (!navigate || keys !== sequence || enteredSequence)) return "unauthorized_sequence";
        // The recording must advance before we send again, even if the menu repeats the same prompt.
        const routeId = auto ? automaticRouteId(transcript, quote, keys) : quote;
        if (!routeId) return "route_rejected";
        if (usedPrompts.has(routeId)) return "duplicate";
        if (attempts >= (mode === "inspect" ? 1 : MAX_NAVIGATION_ACTIONS)) return "limit";
        const { provider, streamSid } = transport;
        const socket = provider.getWebSocket(call.callSid);
        if (!streamSid || !socket || socket.readyState !== socket.OPEN) return "socket_unavailable";
        attempts++;
        if (keys.length > 1) enteredSequence = true;
        usedPrompts.add(routeId);
        spoken = "";
        recordingReady = false;
        voicemailGreeting = false;
        onDecision("phone_menu.key_requested");
        return new Promise((resolve, reject) => {
          sendKeypadFrame(socket, streamSid, keys, (error) => error ? reject(error) : resolve());
        }).then(() => {
          if (isActive()) onTone(socket, streamSid, keys);
          return "queued";
        }, () => {
          if (isActive()) onDecision("phone_menu.tone_failed");
          return "send_failed";
        });
      }
      case "human":
        if (!quote || navigate) return;
        humanAt = Date.now();
        transport.provider.modelSend(call.callSid, {
          type: "session.commentary.append", delegation_id: null,
          content: wrongNumber ? "A person answered. Say exactly: Sorry, wrong number. Then call end_call." : inquiry
            ? "A live person appears to have answered. Respond now and continue the original call objective using the call brief."
            : "A live person answered. Say only: Hi, I’m an AI assistant. Sorry to bother you. Then call end_call.",
        });
        onDecision("phone_menu.human_answered");
        break;
      case "voicemail":
        if (!onVoicemail || !quote) return;
        voicemailGreeting = true;
        speakToVoicemail();
        break;
      case "found":
        if (!navigate || !quote) return;
        onDecision("phone_menu.answer", { answer: quote });
        ended = "hangup.menu_navigation_complete";
        break;
      case "stop":
        ended = endReason("stopped");
        break;
    }
  }

  return {
    inquiry,
    get continueConversation() { return voicemail || (inquiry && !wrongNumber && humanAt !== 0); },
    get speechAllowed() { return (auto && Date.now() >= quietUntil) || voicemail || humanAt !== 0; },
    markRecordingReady() {
      recordingReady = true;
      speakToVoicemail();
    },
    authorizeSilentHuman() {
      if (!inquiry || wrongNumber || latestAudio || latestText || voicemail || ended) return false;
      humanAt = Date.now();
      return true;
    },
    audio(now) {
      if (humanAt || voicemail) return;
      latestAudio = now;
      revision++;
    },
    transcript(now, provider, streamSid, delta = "") {
      if (humanAt || voicemail || !delta.trim()) return;
      if (auto && now - latestText > 8000) spoken = "";
      voicemailGreeting = false;
      latestText = now;
      spoken = (spoken + delta).slice(-4000);
      if (auto) {
        // A single digit or long greeting alone must never mute a receptionist.
        greeting = (greeting + delta).slice(-160);
        const wasQuiet = quietUntil > now;
        const newChoice = announcedKeys(greeting).length > 0;
        if (wasQuiet && !newChoice && /(?:^\s*hello[?!.]*\s*$|\b(?:how (?:may|can) i help|who.s calling|can you hear me)\b)/i.test(greeting)) {
          quietUntil = 0;
          spoken = greeting;
          greeting = "";
          onDecision("phone_menu.speech_resumed");
        } else if ((!wasQuiet || newChoice) && new Set(announcedKeys(spoken)).size >= 2) {
          if (!wasQuiet) onDecision("phone_menu.speech_paused");
          quietUntil = now + 15000;
          greeting = "";
        }
      }
      transcriptVersion++;
      transport = { provider, streamSid };
      revision++;
    },
    tick(now, lastAgentAudioAt = 0) {
      if (ended) return ended;
      if (humanAt) {
        if ((!inquiry || wrongNumber) && (now - humanAt >= 8000 || (lastAgentAudioAt > humanAt && now - lastAgentAudioAt >= 2500))) {
          return endReason("human");
        }
        return null;
      }
      if (!auto && now - call.connectedAt >= (mode === "inspect" ? INSPECT_TIMEOUT_MS : NAVIGATION_TIMEOUT_MS)) return endReason("timeout");
      if (!isActive() || !spoken.trim() || now - Math.max(latestAudio, latestText) < QUIET_MS) return null;
      if (mode === "inspect" && attempts) {
        let next = menuText(spoken);
        if (pin) {
          const approved = menuText(pin.prompt);
          const lastRepeat = next.lastIndexOf(approved);
          if (lastRepeat >= 0) next = next.slice(lastRepeat + approved.length).trim();
          if (!next || firstMenu.includes(next)) {
            spoken = "";
            onDecision("phone_menu.repeated_announcement");
            return null;
          }
        }
        if (reachedVoicemail(next)) return endReason("voicemail");
        if (pin && !announcedKeys(next).length) return endReason("stopped");
        return endReason("complete");
      }
      if (pending || considered === transcriptVersion) return null;
      considered = transcriptVersion;
      const requestedRevision = revision;
      const transcript = spoken;
      let signature;
      if (auto) {
        if (INCOMPLETE_KEY.test(transcript)) return null;
        // Consume this utterance now. A later greeting must never resurrect
        // an option invalidated by speech while the decision was in flight.
        spoken = "";
        if (autoRequests >= MAX_NAVIGATION_ACTIONS) return null;
        if (!announcedKeys(transcript).length && !(onVoicemail && VOICEMAIL_INVITE.test(transcript))) return null;
        signature = transcript.toLowerCase().replace(/[^\p{L}\d]+/gu, " ").trim();
        if (reviewed.has(signature)) return null;
        autoRequests++;
      }
      const request = ++requestCount;
      const source = pin ? "exact" : "model";
      onDecision("phone_menu.decision_requested", { request, mode, source });
      pending = (async () => {
        let action = "unknown";
        let reason = "classifier_error";
        try {
          let result;
          if (pin) {
            if (!matchesInspectionPin(transcript, pin)) {
              action = "wait";
              reason = "prompt_mismatch";
              return;
            }
            firstMenu = menuText(transcript);
            result = { action: "press", keys: pin.key, quote: pin.prompt };
          } else {
            result = await decide({ objective, mode, option, sequence, phoneNumber, afterKeypress: attempts > 0, allowVoicemail: Boolean(onVoicemail), transcript });
          }
          if (["press", "human", "wait", "stop", "voicemail", "found"].includes(result?.action)) action = result.action;
          if (requestedRevision !== revision || !isActive() || ended || humanAt || voicemail) {
            reason = "stale";
            return;
          }
          const candidate = typeof result?.quote === "string" ? result.quote.trim() : "";
          const quote = candidate && candidate.length <= 240 && (pin || transcript.includes(candidate)) ? candidate : "";
          const attemptsBefore = attempts;
          reason = await apply(result, quote, transcript) ?? (quote || action === "stop" ? action : "ungrounded");
          if (auto && attempts > attemptsBefore) reviewed.add(signature);
        } catch {
          if (isActive()) onDecision("phone_menu.decision_failed");
        } finally {
          if (isActive() || voicemail) onDecision("phone_menu.decision_result", {
            request, mode, source, action, reason, elapsedMs: Date.now() - now,
          });
        }
      })().finally(() => { pending = undefined; });
      return null;
    },
  };
}

export function menuInspectionOutcome(events) {
  const has = (name) => events.some(({ evt }) => evt === name);
  const voicemail = events.findIndex(({ evt }) => evt === "hangup.menu_inspection_voicemail");
  if (voicemail >= 0) {
    const queuedAt = events.findIndex(({ evt }) => evt === "phone_menu.tone_queued");
    const verified = queuedAt >= 0 && events.some(({ evt }, index) =>
      evt === "phone_menu.playback_mark" && index > queuedAt && index < voicemail);
    const status = verified ? "completed" : queuedAt >= 0 ? "partial" : "failed";
    const reason = verified
      ? "Confirmed keypad playback and reached voicemail. Ended without leaving a message."
      : "Heard a voicemail invitation without a confirmed keypress.";
    return {
      outcome: { status, successful: verified, source: "menu_inspection", reason },
      custom_analysis_data: { status, call_summary: reason, destination: "voicemail" },
    };
  }
  const answer = events.find(({ evt }) => evt === "phone_menu.answer")?.answer;
  const navigated = Boolean(answer) && has("hangup.menu_navigation_complete");
  const routeReached = navigated || has("hangup.menu_inspection_complete");
  const queued = events.filter(({ evt }) => evt === "phone_menu.tone_queued").length;
  const marks = events.filter(({ evt }) => evt === "phone_menu.playback_mark").length;
  const tonesVerified = queued === 0 || marks >= queued;
  const verified = routeReached && (navigated ? tonesVerified : marks > 0);
  const status = verified ? "completed" : routeReached ? "partial" : "failed";
  const callSummary = verified
    ? navigated ? "Navigated the recorded menu and captured the requested answer."
      : "Sent one menu key, confirmed its playback, captured the next announcement, and ended the call."
    : routeReached ? "Captured a later announcement and ended the call. Twilio did not confirm tone playback."
      : has("phone_menu.human_answered") ? "A live person answered. No automated route was verified."
        : has("hangup.menu_inspection_timeout") && queued
          ? "The call timed out after " + queued + " keypad actions without capturing the requested answer."
          : "The inspection ended without verifying a menu route.";
  return {
    outcome: { status, successful: verified, source: "menu_inspection", reason: callSummary },
    custom_analysis_data: { status, call_summary: callSummary, recorded_answer: answer },
  };
}

export function inspectionAwareAnalysis(record) {
  if (record.analysis?.outcome?.source === "menu_inspection") return record.analysis;
  if (record.events?.some(({ evt }) => evt?.startsWith("hangup.menu_inspection_") || evt === "hangup.menu_navigation_complete")) {
    return menuInspectionOutcome(record.events);
  }
  return record.analysis;
}
