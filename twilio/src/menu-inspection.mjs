import { createKeypadSender } from "./keypad-action.mjs";
import { createSilentNavigation } from "./ivr-v2/adapter.mjs";
import { describeGoal } from "./goals.mjs";
import { createRecordedAnswer } from "./recorded-answer.mjs";
import { MENU_INPUT_MODES } from "./menu-decision.mjs";
import { announcedKeys, quotesKey, menuReplay, menuRestarted, sameMenuReplay, continuesPass, consistentMapping, consistentPrintedKey, groundedOption, pinText, repeatedPass, canPressEarly, newToMenu, playsAgain, returnsToMenu, stillOffered, confirmedCycle, hasReturningPhrase, matchesInspectionPin, menuText } from "./phone-menu.mjs";

export const MENU_INSPECT_INSTRUCTIONS =
  "Listen silently. When Callwright authorizes a reply, say only 'Hi, I’m an AI assistant. Sorry to bother you.' and then end the call.";
export const MENU_NAVIGATE_INSTRUCTIONS = "Listen silently. Callwright handles keypad choices and ends the call.";
export const MENU_WRONG_NUMBER_INSTRUCTIONS = "Listen silently. When Callwright confirms a person has answered, say only: Sorry, wrong number. Then call end_call. Do not ask questions, introduce yourself, or leave a message.";
export const MENU_INQUIRY_INSTRUCTIONS =
  "Listen silently until Callwright says a live person answered or confirms voicemail is recording. Then follow the call brief and its disclosure rules.";

const QUIET_MS = 1700;
const PICKUP_QUIET_MS = 250;
// Room noise can keep the line from ever going quiet. No new words for this long will do.
const PICKUP_TEXT_QUIET_MS = 1000;
// A check that failed, or that new sound put in doubt, runs again on the same words.
const PICKUP_RETRY_MS = 1000;
const PICKUP_RETRIES = 2;
// Sound that started after the last words may be more speech. Noise never gets words.
const PICKUP_UNHEARD_MS = 2500;
// A person often says "Hello?" again while the check runs. A few words don't undo it, but a
// recording that carries on does. Wait this long for the words of sound that just started.
const PICKUP_MORE_CHARS = 24;
const PICKUP_MORE_MS = 1000;
// Speech gets its words within this time. Sound that stays without words for longer is noise.
const WORDS_DUE_MS = 1500;
const WORDS_DUE_LIMIT_MS = 2500;
// New words that don't tell whether the menu still offers a choice. The next check decides by then.
const HELD_PRESS_MS = 8000;
// A speech menu acts on what it heard, or asks again, within a few seconds. A menu that stays
// quiet for this long after Callwright spoke is still waiting for a key.
const SPEECH_ANSWER_MS = 4000;
// A voice that never pauses can't hold a key back for longer than this.
const SPEECH_ANSWER_LIMIT_MS = 10000;
const PICKUP_SHARE = 0.2;   // of the request limit
const EARLY_STABLE_MS = 300;
const EARLY_QUIET_MS = 600;
const MAX_EARLY_PER_MENU = 2;
const MAX_EARLY_PER_CALL = 8;
const OBSERVE_INTERVAL_MS = 12000;
const INSPECT_TIMEOUT_MS = 60000;
const NAVIGATION_TIMEOUT_MS = 210000;
const MAX_NAVIGATION_ACTIONS = 8;
export const MENU_REQUEST_LIMIT = 120;
// An automatic call can hold for hours. Without a check left it cannot tell that
// a person picked up. Four hours of separate announcements 2.5 s apart take
// 5,760 settled checks, plus the early pickup share.
export const HOLD_REQUEST_LIMIT = 10000;
// Silent V2 only. A records menu with a transfer needs over 200 seconds, and
// V2 reads about every 2.5 seconds, so both limits have to rise together.
export const SILENT_NAVIGATION_TIMEOUT_MS = 300000;
const SILENT_REQUEST_LIMIT = 180;
// Two missed transfer offers cost two keys each on the way to a five-key route.
const SILENT_ACTION_LIMIT = 12;

// Shared with the dialer, which must give silent calls a longer carrier limit.
// Inquiry runs on the same engine and talks once a person answers.
export function usesSilentV2({ silentIvrV2, mode, option, sequence, pin, phoneNumber, wrongNumber }) {
  if (!silentIvrV2 || sequence || pin || phoneNumber) return false;
  return mode === "inquiry" || (mode === "navigate" && !option && !wrongNumber);
}
const AUTO_INTERVAL_MS = 5000;
const SPEECH_GAP_MS = 700;
// Without a carrier signal, this much quiet after a confirmed invitation means it is recording.
const VOICEMAIL_QUIET_MS = 3000;
// Later sound may be a beep or a person whose words are not transcribed yet. Allow time for the text.
const VOICEMAIL_SOUND_QUIET_MS = 6000;
// How long a confirmed voicemail may wait for the carrier to say it is recording.
const VOICEMAIL_SIGNAL_MS = 8000;
// Sound after a confirmed voicemail may be a person whose words are not
// transcribed yet. Wait this long after it stops, but not forever: a beep or a
// noisy line never gets a transcript.
const UNHEARD_QUIET_MS = 1700;
const UNHEARD_LIMIT_MS = 5000;
// The longest a person waits for a muted reply to stop.
const PERSON_DRAIN_MS = 3000;

// Only public, single-digit routes. Use the same allowlist at event
// creation and when reading persisted calls. Never copy model text into logs.
export function menuProposal({ mode, action, proposal: p }) {
  if (action !== "press" || !p) return;
  if (mode === "navigate" || mode === "inquiry") {
    if (typeof p.digit !== "string" || !/^[0-9]$/.test(p.digit)) return;
    const safe = { digit: p.digit };
    if (p.monitor === true) {
      safe.monitor = true;
      if (typeof p.verifier_digit === "string" && /^[1-9]$/.test(p.verifier_digit)) safe.verifier_digit = p.verifier_digit;
      if (["public_information", "department", "wait", "restricted", "conflict"].includes(p.verifier_action)) safe.verifier_action = p.verifier_action;
      if (["pending","accepted","verifier_declined","digit_mismatch","error"].includes(p.verification)) safe.verification = p.verification;
    }
    return safe;
  }
  if (mode !== "auto") return;
  const safe = {};
  if (MENU_INPUT_MODES.includes(p.inputMode)) safe.inputMode = p.inputMode;
  if (p.afterSpeech === true) safe.afterSpeech = true;
  for (const key of ["digit", "verifier_digit"]) {
    if (typeof p[key] === "string" && /^[0-9]$/.test(p[key])) safe[key] = p[key];
  }
  for (const key of ["option_span", "selector_destination_span", "verifier_span", "destination_span"]) {
    const span = p[key];
    if (Array.isArray(span) && span.length === 2 && span.every(Number.isSafeInteger) &&
        span[0] >= 0 && span[1] > span[0] && span[1] - span[0] <= 240) safe[key] = span;
  }
  for (const key of ["route", "verifier_route"]) {
    if (["direct", "fallback", "none"].includes(p[key])) safe[key] = p[key];
  }
  if (["department", "public_information", "wait", "restricted", "conflict"].includes(p.verifier_action)) safe.verifier_action = p.verifier_action;
  if (p.monitor === true) safe.monitor = true;
  if (["not_run", "pending", "error", "accepted", "verifier_declined", "route_mismatch", "digit_mismatch",
    "quote_mismatch", "invalid_destination", "mapping_mismatch", "stale"].includes(p.verification)) safe.verification = p.verification;
  if (["exact", "case_only", "selector_longer", "verifier_longer", "different"].includes(p.quote_relation)) safe.quote_relation = p.quote_relation;
  if (typeof p.verifier_quote_verbatim === "boolean") safe.verifier_quote_verbatim = p.verifier_quote_verbatim;
  return Object.keys(safe).length ? safe : undefined;
}

// UTF-16 offsets in concatenated incoming turns. Record only verbatim spans.
function evidenceSpan(text, fragment, end) {
  if (!fragment || fragment.length > 240 || end == null) return;
  const index = text.lastIndexOf(fragment);
  if (index < 0) return;
  const start = end - text.length + index;
  return [start, start + fragment.length];
}

// `plan`: a recording may finish this conversational call, so it has to cover
// every goal the call is scored on. Post-call scoring cannot ask what was missed.
export function menuObjectives({request, constraints, must_confirm}, plan) {
  const questions = [request.summary, request.opening_ask].filter(Boolean);
  const limits = (constraints ?? []).filter(Boolean);
  const required = !plan ? [] : plan.legacy ? must_confirm ?? []
    : plan.goals.filter(g => !g.constraint && (g.when || !questions.includes(g.criterion))).map(describeGoal);
  const goal = [...new Set(questions),
    ...(required.length ? ["The answer must cover every item below, except one whose condition is ruled out:", ...required.map(item => "- " + item)] : []),
  ].join("\n");
  return {
    objective: [...questions, ...limits].join("\n"),
    silentObjective: limits.length ? {goal, caller_constraints: limits} : goal,
  };
}

export function createMenuInspection({ call, information = false, isActive, onTone, onDecision, decide, objective, silentObjective, option, sequence, phoneNumber = false, mode = "inspect", pin, wrongNumber = false, onVoicemail, hangUpOnVoicemail = false, onDraft, stateful = false, silentIvrV2 = false, recordStopRules = false, recordedAnswers = true, finishOnAnswer = false, overlapReads = true, clock, maxRequests }) {
  const inquiry = mode === "inquiry";
  const auto = mode === "auto";
  const navigate = mode === "navigate";
  const routing = stateful && navigate && !option && !sequence && !pin;
  const confirmed = [];
  let queuedRoute;
  let newest;
  let nextRouteAt;
  let candidateAnswer;
  let recordedAnswerVersion;
  let retriedVersion;
  let quietVersion;
  const endReason = (suffix) => `hangup.${inquiry ? "phone_menu_inquiry" : "menu_inspection"}_${suffix}`;
  let latestAudio = 0;
  let latestText = 0;
  let revision = 0;
  let transcriptVersion = 0;
  let incomingChars = 0;
  let lastAudibleChars = 0;
  let replyAt = 0, replyTextStart = 0;   // the reply being heard now
  let pickupReplyStarted = false;
  let pickupGreeting = "";
  let considered = 0;
  let pending;
  let earlyController;
  let earlyVersion = 0;
  let earlyThisMenu = 0;
  let earlyTotal = 0;
  let observeAfter = 0;
  let observedVersion = 0;
  let observationController;
  let checkedRepeat = false;
  let previousMenu;
  let toneQueued = false;
  let checkedAnswer = false;
  let provisional;
  let fallback;
  let transferPending = false;
  let generation = 0;
  let attempts = 0;
  let enteredSequence = false;
  let ended;
  let spoken = "";
  const usedPrompts = new Set();
  const attemptedOptions = [];
  let maybePerson;
  let pickupPending;
  let pickupVersion = 0;
  let pickupChecks = 0;
  let pickupRetries = 0;
  let pickupRetryAt;
  let pickupText = "";
  let failedVersion;
  // Sound after even a short gap, until words arrive for it. Zero when there is none.
  let unheardAt = 0;
  let used = 0;
  let routeHistory = "";
  let autoHistory = "";
  let menuActive = false;
  let detectedAtVersion = 0;
  let nextCheck = 0;
  let lastCheck = 0;
  let lastCycle;
  let loopNoted = false;
  let pendingLoop;
  // Exact excerpts the selector recognized as part of the current menu.
  const menuQuotes = new Set();
  let requestCount = 0;
  // A menu, a hold or a transfer is likely until then. Nothing said to it ends the call.
  let machineUntil = 0;
  // A carrier says a recording has started and nobody has checked what it is yet.
  let recordingUntil = 0;
  let voiceReplyRevision;
  let hybridVoiceConversation = false;
  let previewed = false;
  let replySuppressed = false;
  let replyDelivered = false;
  // Reply playback resets per transcript turn. A spoken selection can still
  // count across pauses, repeated prompts and pending selector requests.
  let spokeOnMenu = false;
  // A choice made just before new sound or words. It is sent unless they show that the menu moved on.
  let heldPress;
  let sendingHeld = false;
  // The menu check under way. A held key may go out before it answers.
  let runningCheck;
  let soundAt = 0;
  // Where the latest stretch of speech began, and when it first went unanswered.
  let speechStart;
  let lastSpeechChars;
  let lastSpeech = -Infinity;
  let unansweredAt = 0;
  // A key held back until the menu shows that Callwright's words did not pick an option.
  let pendingPress;
  let voiceOffered = false;
  let voiceInputVersion;
  let speechBoundary;
  let unclassifiedSpeech;
  let firstMenu = "";
  let humanAt = 0;
  let voicemail = false;
  let recordingReady = false;
  let beepVersion = -1;
  // A recognized menu explained the carrier's recording signal.
  let menuRecording = false;
  let prepared = false;
  let audioTurn = 0;
  let transcriptTurn = 0;
  let invitation;
  let draft;
  let resumeHuman = false;
  // An invitation holds the mute until a human or a new route. Only the
  // current transcript version can authorize leaving a message.
  let voicemailVersion;
  let lastMutedSpeech = -Infinity;
  let draining = false;
  let transport;
  const keypad = createKeypadSender({
    automatic: auto,
    current: () => isActive() && transport ? {
      socket: transport.provider.getWebSocket(call.callSid), streamSid: transport.streamSid,
    } : undefined,
    onQueued(socket, streamSid, keys) {
      if (navigate && !sequence) toneQueued = true;
      // A recording signal from an earlier menu says nothing about a later voicemail.
      if (v2) recordingReady = false;
      onTone(socket, streamSid, keys);
    },
  });

  const silentV2 = stateful && usesSilentV2({ silentIvrV2, mode, option, sequence, pin, phoneNumber, wrongNumber });
  const requestLimit = maxRequests ?? (silentV2 ? SILENT_REQUEST_LIMIT : auto ? HOLD_REQUEST_LIMIT : MENU_REQUEST_LIMIT);
  const requestWarning = requestLimit * 0.8;
  // Hold announcements repeat too. A call waiting for a person stays on, and
  // repeats do not earn extra checks.
  const endsOnLoop = auto && !call.onHuman;

  function ask(input) {
    used++;
    onDecision("phone_menu.request", { mode, used, limit: requestLimit, verification: Boolean(input.verifyRoute) });
    if (used === requestWarning) onDecision("phone_menu.budget_warning", { used });
    if (used === requestLimit) onDecision("phone_menu.budget_exhausted", { used });
    return decide(input);
  }

  // A muted reply may still be playing out. Stop it first, so the person never
  // hears its tail, but don't leave them in silence if it runs on.
  let personSince;
  function answerPerson() {
    const now = Date.now();
    if (personSince === undefined) {
      personSince = now;
      if (now - lastMutedSpeech < SPEECH_GAP_MS) transport.provider.modelSend(call.callSid, {
        type: "session.commentary.append", delegation_id: null,
        content: "Stop speaking immediately. Your reply was muted. Wait silently for the next instruction.",
      });
    }
    if (now - lastMutedSpeech >= SPEECH_GAP_MS || now - personSince >= PERSON_DRAIN_MS) speakToPerson();
  }

  function speakToPerson() {
    humanAt = Date.now();
    draining = false;
    transport.provider.modelSend(call.callSid, {
      type: "session.commentary.append", delegation_id: null,
      content: wrongNumber ? "A person answered. Say exactly: Sorry, wrong number. Then call end_call." : inquiry
        ? "A live person appears to have answered. Respond now and continue the original call objective using the call brief."
        : "A live person answered. Say only: Hi, I’m an AI assistant. Sorry to bother you. Then call end_call.",
    });
    onDecision("phone_menu.human_answered");
  }

  // Two checks agreed on voicemail. Leave a message only once the carrier has
  // said it is recording, as on every other call. Later words are checked first,
  // so a person or a new menu that takes over cancels it.
  let voicemailSince, unheardSince;
  // Unset until the model has read the caller's own limits. A failed check is
  // asked again until the wait runs out, and never counts as permission.
  let messageAllowed, askingPermission = false;
  function checkPermission() {
    if (askingPermission || messageAllowed !== undefined) return;
    askingPermission = true;
    (async () => ask({ mode: "navigate", silentNavigation: { phase: "permission", goal, segments: [], tones: [] } }))()
      .then(d => {
        if (typeof d?.allowed !== "boolean") return;
        messageAllowed = d.allowed;
        if (!d.allowed) onDecision("voicemail.message_ruled_out");
      }, () => {}).finally(() => { askingPermission = false; });
  }

  function answerVoicemail(now) {
    if (!v2.voicemail) voicemailSince = undefined;
    else voicemailSince ??= now;
    const current = v2.voicemail === "current";
    voicemailVersion = current ? transcriptVersion : undefined;
    if (!current) {
      draining = false;
      unheardSince = undefined;
      return null;
    }
    if (!hangUpOnVoicemail && onVoicemail) checkPermission();
    if (latestAudio <= latestText || now - latestAudio >= UNHEARD_QUIET_MS) unheardSince = undefined;
    else if (now - (unheardSince ??= now) < UNHEARD_LIMIT_MS) return null;
    if (!onVoicemail) return endReason("voicemail");
    if (hangUpOnVoicemail) recordingReady = true;
    if (messageAllowed === false) return endReason("voicemail");
    if (hangUpOnVoicemail || messageAllowed) speakToVoicemail();
    return !voicemail && !draining && now - voicemailSince >= VOICEMAIL_SIGNAL_MS ? endReason("voicemail") : null;
  }

  const goal = silentObjective ?? objective;
  const v2 = silentV2
    ? createSilentNavigation({
        call, isActive,
        // An approved destination limits the route, not the question.
        objective: !option ? goal : {
          goal: goal.goal ?? goal,
          caller_constraints: [...(goal.caller_constraints ?? []), 'In a phone menu, only choose the option for "' + option + '".'],
        },
        ...(inquiry && {
          mode, recordedAnswers,
          hangups: { complete: endReason("complete"), stopped: endReason("stopped"), timeout: endReason("timeout") },
          onAnswered: answerPerson,
        }),
        ask, keypad, onDecision, clock, overlapReads,
        timeout: SILENT_NAVIGATION_TIMEOUT_MS, requestLimit, actionLimit: SILENT_ACTION_LIMIT,
        // Outside ask(), so recording never spends the call's own requests.
        readEnding: recordStopRules ? decide : undefined,
      }) : null;

  // An automatic call can finish on a recording too. Calls that connect the owner need a person.
  const recorded = auto && finishOnAnswer && !call.onHuman ? createRecordedAnswer({ goal, ask, onDecision }) : undefined;
  let voiceOnly = false;
  let heardMachine = false;
  // Keys show a machine, and so do a menu, a hold or a transfer, or a full check that did not
  // hear a person. A system that takes only speech is a conversation, which the voice finishes itself.
  function recordedPlaying(now) {
    return isActive() && !ended && !humanAt && !voicemail && !prepared && !maybePerson && !voiceOnly &&
      (heardMachine || menuActive || attempts > 0 || machineUntil > now);
  }

  // Observe only. Never consume spoken, open a keypad window, mute Live or
  // delay the ordinary decision. New words replace, rather than queue behind,
  // an obsolete snapshot once the outstanding check finishes.
  // An ordinary call needs this only while a menu or hold is likely. A person
  // who answers then may get a reply meant for the recording, without the opening.
  function checkPickup(now) {
    if (maybePerson) {
      settlePerson(now).catch(() => { if (isActive()) onDecision("phone_menu.decision_failed"); });
      return;
    }
    const likely = machineUntil > now;
    if (!auto || !(call.onHuman || likely) || pickupPending ||
        (pickupVersion === transcriptVersion && !(pickupRetryAt <= now)) ||
        pickupChecks >= requestLimit * PICKUP_SHARE || used >= requestWarning) return;
    // The ordinary check takes over once it is quiet, and uses up the words. If it failed too,
    // the retry works from its own copy.
    const again = likely && !pending && pickupVersion === transcriptVersion && failedVersion === transcriptVersion;
    const text = again ? pickupText : spoken;
    if (!text.trim()) return;
    const quiet = now - Math.max(latestAudio, latestText);
    const heard = !likely || !unheardAt;
    const still = quiet >= (heard ? PICKUP_QUIET_MS : PICKUP_TEXT_QUIET_MS);
    const paused = still || (likely && now - latestText >= PICKUP_TEXT_QUIET_MS &&
      (heard || now - unheardAt >= PICKUP_UNHEARD_MS));
    if (!paused || (quiet >= QUIET_MS && !again) || !pickupAllowed()) return;
    if (pickupVersion !== transcriptVersion) pickupRetries = 0;
    pickupVersion = transcriptVersion;
    pickupRetryAt = undefined;
    pickupChecks++;
    pickupText = text;
    pickupPending = evaluatePickup(now, attempts, text, likely, still).finally(() => { pickupPending = undefined; });
  }

  function pickupAllowed() {
    return isActive() && !ended && !humanAt && !voicemail && !recordingReady && !prepared &&
      voicemailVersion === undefined && !invitation && !pendingLoop &&
      (!attempts || call.playedTone === attempts);
  }

  // The check heard a person, but there has been more sound since.
  async function settlePerson(now) {
    const { result, quote, transcript, chars, epoch, keysSent, at } = maybePerson;
    if (epoch !== generation || keysSent !== attempts || !pickupAllowed()) {
      maybePerson = undefined;
      return;
    }
    const more = incomingChars > chars ? autoHistory.slice(chars - incomingChars).trim() : "";
    if (more.length > PICKUP_MORE_CHARS || /\p{N}/u.test(more)) {
      maybePerson = undefined;
      return;
    }
    const quiet = now - Math.max(latestAudio, latestText);
    // Endless noise never gets words, so it can't hold a person up for long.
    if (now - at < PICKUP_UNHEARD_MS && (quiet < PICKUP_QUIET_MS || (!more && now - at < PICKUP_MORE_MS))) return;
    maybePerson = undefined;
    onDecision("phone_menu.person_settled", { waitedMs: now - at });
    await apply(result, quote, transcript);
  }

  async function evaluatePickup(now, keysSent, transcript, likely, still) {
    const version = transcriptVersion, heard = revision, epoch = generation, turn = audioTurn, chars = incomingChars;
    const details = { request: ++requestCount, mode, source: "early_pickup" };
    let action = "unknown", reason = "classifier_error";
    try {
      onDecision("phone_menu.decision_requested", details);
      const handoffContext = autoHistory.endsWith(transcript)
        ? (routeHistory + autoHistory.slice(0, -transcript.length)).slice(-4000) : undefined;
      const result = await ask({ mode, humanOnly: true, transcript, handoffContext });
      action = result?.action === "human" ? "human" : "wait";
      const quote = typeof result?.quote === "string" ? result.quote.trim() : "";
      // Noise that was already there does not undo a greeting. New sound may be a recording
      // whose words are still to come.
      const changed = still || !likely ? heard !== revision : version !== transcriptVersion || turn !== audioTurn;
      if (epoch !== generation || keysSent !== attempts || !pickupAllowed() || (changed && (call.onHuman || action !== "human"))) reason = "stale";
      else if (action !== "human") reason = "wait";
      else if (quote.length > 240 || !/\p{L}/u.test(quote)) reason = "ungrounded";
      else if (!call.onHuman && !transcript.trimEnd().endsWith(quote)) reason = "ungrounded";
      else {
        if (changed) {
          maybePerson = { result, quote, transcript, chars, epoch, keysSent, at: Date.now() };
          reason = "heard_more";
        } else reason = await apply(result, quote, transcript);
      }
    } catch {
      if (isActive()) onDecision("phone_menu.decision_failed");
    } finally {
      if (isActive()) onDecision("phone_menu.decision_result", { ...details, action, reason, elapsedMs: Date.now() - now });
      if (likely && version === transcriptVersion && epoch === generation && pickupRetries < PICKUP_RETRIES &&
          (reason === "classifier_error" || (action === "human" && reason === "stale"))) {
        pickupRetries++;
        pickupRetryAt = Date.now() + PICKUP_RETRY_MS;
      }
    }
    return reason;
  }

  function resetMenu(newRoute = false) {
    hybridVoiceConversation = false;
    unclassifiedSpeech = undefined;
    maybePerson = undefined;
    draft = undefined;
    invitation = undefined;
    heldPress = undefined;
    if (newRoute) {
      pickupRetryAt = failedVersion = undefined;
      pickupText = "";
      replySuppressed = false;
      prepared = false;
      spokeOnMenu = false;
      lastSpeechChars = undefined;
      pendingPress = undefined;
      voiceOffered = false;
      speechBoundary = undefined;
    }
    autoHistory = "";
    menuActive = false;
    detectedAtVersion = 0;
    lastCycle = undefined;
    pendingLoop = undefined;
    loopNoted = false;
    menuQuotes.clear();
    previewed = false;
    nextCheck = 0;
  }
  function prepareVoicemail() {
    if (!auto || prepared || !onVoicemail || recordingReady || !isActive() || humanAt || ended || voicemail) return;
    prepared = true;
    expectMachine();
    onDecision("voicemail.prepared");
    transport.provider.modelSend(call.callSid, {
      type: "session.commentary.append", delegation_id: null,
      content: hangUpOnVoicemail
        ? "This may be voicemail. Stay silent and do not leave a message. Callwright ends the call if it is. If a person answers, listen to them."
        : "Prepare the voicemail message silently. Do not speak at the beep. Wait for Callwright to tell you it is recording. If a person answers, listen to them.",
    });
  }

  function speakToVoicemail() {
    if (!onVoicemail || !recordingReady || voicemailVersion !== transcriptVersion || humanAt || voicemail || ended || !isActive()) return;
    if (hangUpOnVoicemail) {
      voicemail = true;
      onVoicemail(transport.provider);
      return;
    }
    if (draft) {
      const frames = draft.frames;
      draft = undefined;
      voicemail = true;
      onVoicemail(transport.provider, true);
      for (const replay of frames) replay();
      return;
    }
    // A continuous GPT-Live stream can already be mid-word behind the mute.
    // Stop that draft, then request a fresh opening after a speech gap.
    if (Date.now() - lastMutedSpeech < SPEECH_GAP_MS) {
      if (!draining) {
        draining = true;
        onDecision("voicemail.draft_suppressed");
        transport.provider.modelSend(call.callSid, {
          type: "session.commentary.append", delegation_id: null,
          content: "Stop speaking immediately. Your draft was muted. Wait silently for the voicemail instruction.",
        });
      }
      return;
    }
    onVoicemail(transport.provider);
    draining = false;
    voicemail = true;
  }

  function confirmMenu(version, settled = true) {
    invitation = undefined;
    if (!menuActive) detectedAtVersion = version;
    menuActive = true;
    // The carrier's recording is a menu. A beep may still mean voicemail, and
    // so may a menu that has only been partly heard.
    if (settled && beepVersion < 0 && version === transcriptVersion) {
      recordingUntil = 0;
      menuRecording = true;
    }
    expectMachine();
  }

  function pressPending() {
    const { result, quote, evidence, destination, proposal, epoch, request } = pendingPress;
    pendingPress = undefined;
    if (epoch !== generation || !isActive() || ended || humanAt || voicemail || (recordingReady && !menuRecording) || prepared) return;
    pending = (async () => {
      let reason = "classifier_error";
      try {
        reason = await apply(result, quote, evidence, { destination, send: keypad.open(transport) });
      } catch {
        if (isActive()) onDecision("phone_menu.decision_failed");
      } finally {
        if (isActive() || reason === "send_unconfirmed") onDecision("phone_menu.decision_result", {
          request, mode, source: "after_speech", action: "press", reason, elapsedMs: 0,
          proposal: menuProposal({ mode, action: "press", proposal }),
        });
      }
    })().finally(() => { pending = undefined; });
  }

  // When words for the latest sound should have arrived.
  function wordsDue(since) {
    return Math.min(Math.max(latestText, soundAt) + WORDS_DUE_MS, since + WORDS_DUE_LIMIT_MS);
  }

  function pressHeld(now) {
    const { added, at, epoch, request, proposal, press, check } = heldPress;
    const offered = check(added);
    if (offered === false || now >= at + HELD_PRESS_MS || epoch !== generation || !isActive() || ended || humanAt || voicemail || (recordingReady && !menuRecording) || prepared) {
      heldPress = undefined;
      return;
    }
    // Sound after the last words may be a person, even when those words were another option.
    if ((!offered || soundAt > latestText) && now < wordsDue(at)) return;
    if (!offered && menuText(added)) return;
    heldPress = undefined;
    const running = pending;
    sendingHeld = true;
    pending = (async () => {
      let reason = "classifier_error";
      try {
        reason = await press(keypad.open(transport));
      } catch {
        if (isActive()) onDecision("phone_menu.decision_failed");
      } finally {
        if (isActive() || reason === "send_unconfirmed") onDecision("phone_menu.decision_result", {
          request, mode, source: "held", action: "press", reason, elapsedMs: 0,
          proposal: menuProposal({ mode, action: "press", proposal }),
        });
      }
    })().finally(() => {
      sendingHeld = false;
      // The check that was running is still the one to wait for.
      pending = running && runningCheck === running ? running : undefined;
    });
  }

  function trackVoiceConversation() {
    // Speech and the confirmed invitation can arrive in either order.
    if (call.onHuman && replyDelivered && voiceReplyRevision === revision && !hybridVoiceConversation) {
      hybridVoiceConversation = true;
      onDecision("phone_menu.hybrid_voice_conversation");
    }
  }

  function expectMachine() {
    hybridVoiceConversation = false;
    unclassifiedSpeech = undefined;
    voiceReplyRevision = undefined;
    machineUntil = Date.now() + 15000;
  }

  function resumeLiveReply(unheard = true) {
    resumeHuman = false;
    if (call.onHuman) return call.onHuman({ replyStarted: pickupReplyStarted, greeting: pickupGreeting,
      // Only what they can have heard. Empty when unsure.
      reply: pickupReplyStarted && lastMutedSpeech < replyAt ? (call.agentText || "").slice(replyTextStart) : "" });
    onDecision("phone_menu.speech_resumed");
    transport.provider.modelSend(call.callSid, {
      type: "session.commentary.append", delegation_id: null,
      content: unheard
        ? "A live person answered after a menu. They heard nothing you said before. Respond now from the beginning, with your full opening from the original call brief."
        : "A live person answered after a menu. They did not hear anything you said before they spoke. If your reply to them has not included your full opening from the original call brief, say it now, even if you already said it to the recording. If it has, do not repeat it. Listen to them.",
    });
  }

  async function apply(result, quote, transcript, { destination, send, route = false } = {}) {
    if (auto) {
      if (result?.action === "human" && quote) {
        if (call.onHuman) {
          if (beepVersion === transcriptVersion || result.livePerson !== true || !transcript.trimEnd().endsWith(quote.trim())) {
            onDecision("handoff.human_unconfirmed");
            return "unconfirmed";
          }
          // Live can reply between greeting fragments or during classification.
          // Ignore replies to earlier IVR turns, even within the same transcript.
          const trailingSpace = autoHistory.length - autoHistory.trimEnd().length;
          const greetingStart = incomingChars - trailingSpace - quote.trim().length;
          pickupReplyStarted = lastAudibleChars > greetingStart;
          pickupGreeting = quote;
        }
        maybePerson = pendingPress = heldPress = undefined;
        const cancelDraft = Boolean(draft) || Date.now() - lastMutedSpeech < SPEECH_GAP_MS;
        draft = undefined;
        humanAt = Date.now();
        recorded?.reset();
        heardMachine = false;
        if (transferPending) {
          transferPending = false;
          onDecision("inquiry.transfer_completed");
        }
        const wasMuted = prepared || voicemailVersion !== undefined || (replySuppressed && !replyDelivered);
        const afterMachine = attempts > 0 || menuActive || machineUntil > humanAt;
        prepared = false;
        voicemailVersion = undefined;
        // Hybrid call control supplies its own greeting. Never request a
        // second opening from the ordinary call brief.
        if (call.onHuman && !cancelDraft) {
          resumeLiveReply();
          return "human";
        }
        if (cancelDraft) {
          resumeHuman = true;
          transport.provider.modelSend(call.callSid, {
            type: "session.commentary.append", delegation_id: null,
            content: "Stop the muted draft now. Stay silent until instructed to resume.",
          });
        } else if (wasMuted || afterMachine) resumeLiveReply(wasMuted);
        return "human";
      }
      if (result?.action === "menu" && quote) {
        if (hybridVoiceConversation && ["voice", "both"].includes(result.inputMode) && !recordingReady) return "menu";
        // The voice must reach a person on these calls. An unclear input mode
        // is no evidence of a keypad menu, so it cannot start a menu or end a
        // spoken exchange that is already under way.
        if (call.onHuman && result.inputMode === "unknown" && (!menuActive || hybridVoiceConversation) && !recordingReady) return "menu";
        confirmMenu(transcriptVersion);
        return "menu";
      }
      if (result?.action === "incomplete") {
        spoken = transcript;
        return "incomplete";
      }
      if (!["press", "voicemail"].includes(result?.action)) return "wait";
    }
    switch (result?.action) {
      case "press": {
        const keys = result.keys;
        if (!quote && !route) return "ungrounded";
        if (typeof keys !== "string" || !keys.length || [...keys].some((key) => !"0123456789*#".includes(key))) return "invalid_key";
        if (navigate && keys.length === 1 && "0*#".includes(keys)) return "restricted_key";
        if (keys.length > 1 && (!navigate || keys !== sequence || enteredSequence)) return "unauthorized_sequence";
        // The recording must advance before we send again, even if the menu repeats the same prompt.
        const routeId = route ? transcript.trim() : auto ? keys + ":" + menuText(destination)
          : navigate && !sequence ? menuText(quote) : quote;
        if (!routeId) return "route_rejected";
        if (usedPrompts.has(routeId)) return "duplicate";
        if (attempts >= (mode === "inspect" ? 1 : MAX_NAVIGATION_ACTIONS)) return "limit";
        if (auto && result.route === "fallback" && (!information || fallback || !attempts)) return "route_rejected";
        const status = await send(keys, () => {
          if (auto) {
            if (result.route === "fallback") {
              fallback = "alternate";
              onDecision("inquiry.alternate_selected", { reason: "unanswered_return" });
            }
            routeHistory = "";
            previousMenu = transcript;
            // The tone must not wait behind speech that is still playing.
            if (spokeOnMenu) {
              try { transport.provider.twilioSend?.(call.callSid, { event: "clear", streamSid: transport.streamSid }); }
              catch { onDecision("phone_menu.clear_failed"); }
            }
            attemptedOptions.push(quote);
            resetMenu(true);
            // The signal was about the menu we are leaving. Speech still waits
            // until the next one is recognized.
            beepVersion = -1;
            expectMachine();
          }
          if (mode === "inspect") firstMenu = transcript;
          if (navigate && !sequence) {
            toneQueued = false;
            checkedAnswer = false;
            previousMenu = transcript;
            observeAfter = 0;
            observedVersion = 0;
            checkedRepeat = false;
            provisional = undefined;
          }
          attempts++;
          voiceOnly = false;
          recorded?.key(keys, Date.now());
          earlyThisMenu = 0;
          if (keys.length > 1) enteredSequence = true;
          usedPrompts.add(routeId);
          spoken = "";
          recordingReady = false;
          voicemailVersion = undefined;
          onDecision("phone_menu.key_requested");
        });
        if (route && status === "queued") queuedRoute = { menu: transcript, keys, destination };
        if (status === "send_failed" && isActive()) onDecision("phone_menu.tone_failed");
        return status;
      }
      case "human":
        if (!quote || navigate) return;
        speakToPerson();
        break;
      case "voicemail":
        if (!onVoicemail || !quote) return;
        voicemailVersion = transcriptVersion;
        prepareVoicemail();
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

  // Observe after dispatch. No control over the keypad or the next decision.
  async function monitorRoute(context, request, digit) {
    const proposal = { digit, monitor: true, verification: "error" };
    try {
      const check = await ask({ ...context, verifyRoute: true, verifyCycle: false });
      proposal.verifier_action = check.action;
      proposal.verifier_digit = check.keys;
      proposal.verification = !["public_information", "department"].includes(check.action)
        ? "verifier_declined" : check.keys === digit ? "accepted" : "digit_mismatch";
    } catch { /* Diagnostics are best effort. */ }
    if (isActive()) onDecision("phone_menu.monitor_result", {
      request, proposal: menuProposal({ mode, action: "press", proposal }),
    });
  }

  // A queued write is not playback. Keep collecting speech while waiting for
  // the matching mark, but don't authorize another decision in that gap.
  function routeTick(now, quietCheck) {
    if (attempts !== confirmed.length) {
      if (!queuedRoute || call.playedTone !== attempts) return;
      confirmed.push(queuedRoute);
      queuedRoute = undefined;
    }
    if (transcriptTurn !== audioTurn || now < nextRouteAt || used >= requestLimit) return;
    const transcript = spoken;
    const version = considered = transcriptVersion;
    // Consume evidence once. Errors, partial results and route changes break the pair.
    const previousAnswer = recordedAnswerVersion;
    recordedAnswerVersion = undefined;
    quietVersion = undefined;
    // A transient error and a quiet recheck share one extra request per snapshot.
    if (quietCheck) retriedVersion = version;
    const turn = audioTurn;
    const startedAt = Date.now();
    const send = keypad.open(transport);
    const request = ++requestCount;
    const source = quietCheck ? "navigation_quiet" : "navigation";
    const level = attempts;
    const sameLevel = () => isActive() && !ended && !humanAt && !voicemail &&
      level === attempts && level === confirmed.length;
    const current = () => sameLevel() && turn === audioTurn && version === transcriptVersion;
    const navigation = { history: [...confirmed], newest: quietCheck ? undefined : newest };

    const context = { mode, objective, transcript, afterKeypress: attempts > 0, previousMenu };
    onDecision("phone_menu.decision_requested", {request, mode, source});
    pending = (async () => {
      let action = "wait", reason = "classifier_error", proposal, staleCause;
      try {
        let d;
        try {
          d = await ask({ ...context, navigation });
        } catch (error) {
          // Only retry inference. Once a send was attempted its delivery may be unknown.
          if (current() && retriedVersion !== version && used < requestLimit) {
            retriedVersion = version;
            considered = -1;
            nextRouteAt = now + (Date.now() - startedAt) + 1000;
          }
          throw error;
        }
        if (typeof d?.keys === "string" && /^[1-9]$/.test(d.keys)) {
          action = "press";
          proposal = { digit: d.keys };
        }
        const expectedState = level ? "submenu" : "menu";
        const mapped = proposal && d.state === expectedState && d.mapping === "unique" &&
          typeof d.destination === "string" && d.destination.trim() && d.destination.length <= 240;
        const answer = d.progress === "complete" && typeof d.answer === "string" && d.answer.trim();
        // The next sentence can be clipped even when the requested facts are complete.
        // Two successive, growing reads of the same recording can finish without silence.
        const recorded = answer && d.state === "answer" && d.keys === "" &&
          (!d.mapping || d.mapping === "none") && ["other","options","fragment"].includes(d.ending);
        const advanced = version !== transcriptVersion;
        // A complete choice can be followed by a clipped option while the menu
        // continues. A settled fragment still gets the existing quiet recheck.
        const continuingChoice = advanced && !quietCheck && d.ending === "fragment" &&
          d.progress === "open" && d.answer === "";
        const eligible = mapped && (continuingChoice ||
          (d.ending === "options" && ["open","partial"].includes(d.progress)));
        // A pause alone changes neither the menu level nor the recorded facts.
        if (!sameLevel()) {
          reason = "stale";
          staleCause = level !== attempts || level !== confirmed.length ? "menu_level" : "call_state";
          return;
        }
        // Quiet rechecks and error retries both set retriedVersion.
        if (turn !== audioTurn && (retriedVersion === version || (!eligible && !recorded))) {
          reason = "stale";
          staleCause = "audio_turn";
          return;
        }
        if (recorded && !quietCheck) {
          action = "found";
          recordedAnswerVersion = version;
          // Resumed audio without text may be a correction. Keep this read as
          // evidence, but don't finish or arm the quiet fallback until it is transcribed.
          if (transcriptTurn !== audioTurn) { reason = "provisional"; return; }
          // A clipped ending only counts while the recording is still advancing.
          if (previousAnswer !== undefined && previousAnswer < version && (advanced || d.ending !== "fragment")) {
            await apply({ action }, answer, transcript);
            reason = "recording_complete";
            return;
          }
          if (advanced || d.ending === "fragment") { reason = "provisional"; return; }
        }
        if (advanced && (quietCheck || !eligible)) {
          reason = "stale";
          staleCause = quietCheck ? "quiet_update" : d.ending === "fragment" ? "fragment" :
            proposal ? "ineligible_selection" : "transcript_update";
          return;
        }
        const unresolved = d.keys === "" && d.mapping === "none" &&
          ["uncertain", "transition", expectedState].includes(d.state);
        const clippedChoice = d.state === expectedState && d.mapping === "unique" && proposal;
        if (!eligible && retriedVersion !== version && d.progress === "open" &&
            ((d.ending === "options" && unresolved) ||
             (d.ending === "fragment" && (unresolved || clippedChoice)))) {
          quietVersion = version;
        }
        if (d.ending === "fragment" && !eligible) { reason = "incomplete"; return; }
        if (d.progress === "complete") {
          if (!answer) { reason = "incomplete"; return; }
          action = "found";
          proposal = undefined;
          // A terminal announcement can still be followed by a correction
          // in the same turn. A single assessment needs inbound quiet.
          candidateAnswer = answer;
          reason = "provisional";
          return;
        }
        if (d.ending === "person" || d.ending === "voicemail") {
          ended = endReason("stopped");
          reason = d.ending === "person" ? "human" : "voicemail";
          return;
        }
        if (d.progress !== "partial" && d.ending === "transfer" && d.state === "transition" && !d.keys && confirmed.length) {
          // Keep the confirmed path, but never carry an old option across a transfer.
          spoken = "";
          reason = "transfer";
          return;
        }
        if (!["open","partial"].includes(d.progress)) { reason = "incomplete"; return; }
        if (!mapped) {
          reason = d.state === "replay" ? "repeat" : "deferred";
          return;
        }
        if (!eligible) { reason = "route_rejected"; return; }
        reason = await apply({ action, keys: d.keys }, "", transcript, { send, route: true, destination: d.destination });
        if (reason === "stale") staleCause = "transport";
        if (reason === "queued" && used < requestWarning) {
          proposal = { digit: d.keys, monitor: true, verification: "pending" };
          void monitorRoute(context, request, d.keys);
        }
      } catch {
        if (isActive()) onDecision("phone_menu.decision_failed");
      } finally {
        onDecision("phone_menu.decision_result", { request, mode, source, action, reason, ...(staleCause && {staleCause}), elapsedMs: Date.now() - now,
          proposal: menuProposal({mode, action, proposal}) });
      }
    })().finally(() => { pending = undefined; });
  }

  return {
    inquiry,
    ...(v2 && { playback: v2.playback, finishNavigation: v2.finish }),
    checkPickup,
    // Only called after hangup. A closed socket may never acknowledge its send.
    async settleKeypadSend() {
      if (keypad.disconnect()) await pending;
    },
    transfer(step) {
      if (!information || !auto || !isActive() || ended || voicemail || menuActive && !humanAt) return "unavailable";
      if (step === "request" && !fallback) {
        fallback = "requested";
        onDecision("inquiry.transfer_requested", { reason: "unanswered" });
        return "ask";
      }
      if (step !== "confirmed" || (fallback && fallback !== "requested")) {
        onDecision("inquiry.fallback_exhausted");
        return "exhausted";
      }
      fallback = "transferring";
      transferPending = true;
      generation++;
      revision++;
      humanAt = latestAudio = latestText = 0;
      spoken = "";
      previousMenu = undefined;
      routeHistory = "";
      resetMenu(true);
      recordingUntil = 0;
      expectMachine();
      onDecision("inquiry.transfer_confirmed");
      return "listen";
    },
    // The menu gave way to someone, or something, that Callwright answered.
    get answered() { return voicemail || humanAt !== 0; },
    // What a recording said, once it had given everything the call asked for.
    get recordedAnswer() {
      if (!recorded?.answer || ended || humanAt || voicemail) return;
      return { answer: recorded.answer, verified: true, source: "navigation_v2", playbackConfirmed: (call.playedTone ?? 0) >= attempts };
    },
    // A chosen key is waiting to go out, or its delivery isn't settled yet.
    get pressing() {
      return (heldPress && !humanAt && Date.now() < heldPress.at + HELD_PRESS_MS) ||
        (pendingPress && !humanAt && Date.now() < pendingPress.at + SPEECH_ANSWER_LIMIT_MS) || keypad.sending;
    },
    // The caller of tick() found that a reported loop is no reason to hang up.
    dismissLoop() { pendingLoop = undefined; },
    get continueConversation() { return voicemail || (inquiry && !wrongNumber && humanAt !== 0); },
    resumeAfterVoicemail() {
      if (!voicemail) return;
      voicemail = recordingReady = false;
      recordingUntil = 0;
      voicemailVersion = undefined;
      humanAt = Date.now();
    },
    get speechAllowed() {
      if (resumeHuman) return false;
      if ((prepared || voicemailVersion !== undefined) && !voicemail && !humanAt) return false;
      return (auto && Date.now() >= recordingUntil) || voicemail || humanAt !== 0;
    },
    // Callwright may talk to a menu, but a goodbye it hears is not the end of the call.
    get onMachine() {
      if (!this.speechAllowed) return true;
      if (!auto || humanAt || voicemail || (hybridVoiceConversation && !recordingReady)) return false;
      const exhausted = used >= requestLimit && !pending && !pendingLoop;
      return !exhausted && voiceReplyRevision !== revision && Date.now() < machineUntil;
    },
    markRecordingReady(answeredBy) {
      if (recordingReady || humanAt || voicemail || ended || !onVoicemail || !isActive()) return;
      recordingReady = true;
      if (v2) {
        answerVoicemail(Date.now());
        return;
      }
      beepVersion = answeredBy === "machine_end_beep" ? transcriptVersion : -1;
      menuRecording = false;
      const recordingAt = Date.now();
      // A beep during an invitation can start generation, never playback.
      // A changed transcript still requires a fresh, grounded decision.
      if (onDraft && !hangUpOnVoicemail && answeredBy === "machine_end_beep" && invitation && invitation.turn === audioTurn &&
          voicemailVersion !== transcriptVersion && recordingAt - lastMutedSpeech >= SPEECH_GAP_MS &&
          recordingAt - latestAudio < SPEECH_GAP_MS && recordingAt - invitation.at < AUTO_INTERVAL_MS &&
          autoHistory.includes(invitation.quote) && !menuActive) {
        draft = { at: recordingAt, frames: [], quote: invitation.quote };
        lastCheck = 0;
        onDraft(transport.provider);
        onDecision("voicemail.draft_started");
      }
      invitation = undefined;
      // A late carrier false positive must not interrupt a live exchange.
      if (auto && voicemailVersion === undefined && ((latestText && !call.firstAgentSpeechAt) || machineUntil > Date.now())) {
        expectMachine();
        recordingUntil = machineUntil;
      }
      speakToVoicemail();
      // The beep can arrive between preview and the full decision. Bring
      // that check forward, without letting the preview itself authorize speech.
      if (auto && previewed && !menuActive && !voicemail && !draining) {
        nextCheck = draft ? recordingAt + 400 : 0;
        if (!draft) this.tick(recordingAt);
      }
    },
    holdDraft(replay, speech, audio) {
      if (!draft) return;
      if (Date.now() - draft.at > 2500 || draft.frames.length >= 256) {
        draft = undefined;
        onDecision("voicemail.draft_expired");
        return;
      }
      // Preserve a little pre-roll without queuing all the generated silence.
      if (speech || !audio) draft.started = true;
      if (!draft.started && audio && draft.frames.length >= 2) draft.frames.shift();
      draft.frames.push(replay);
    },
    authorizeSilentHuman() {
      if (!inquiry || wrongNumber || latestAudio || latestText || voicemail || ended) return false;
      humanAt = Date.now();
      return true;
    },
    agentAudio(muted) {
      if (muted) lastMutedSpeech = Date.now();
      if (!auto || humanAt || voicemail) return;
      if (muted) replySuppressed = true;
      else {
        replyDelivered = spokeOnMenu = true;
        // Speech after a gap is a fresh reply, not the tail of the muted one.
        const now = Date.now();
        if (now - lastMutedSpeech >= SPEECH_GAP_MS) replySuppressed = false;
        if (speechStart === undefined || now - lastSpeech >= SPEECH_GAP_MS) {
          speechStart = incomingChars;
          replyAt = now;
          replyTextStart = (call.agentText || "").length;
        }
        lastSpeechChars = incomingChars;
        lastSpeech = now;
        unansweredAt ||= now;
        // Words that began before a greeting are no reply to it.
        if (call.onHuman) lastAudibleChars = speechStart;
        trackVoiceConversation();
        const boundary = { text: autoHistory, chars: incomingChars };
        // Until this follow-up is classified, keep the preceding spoken
        // selection as the reference for a possible keypad-only submenu.
        // A wait decision can recognize voice input without opening a
        // conversation. A long hold clears that opening, not the selection.
        const afterVoice = call.onHuman && voiceOffered && speechBoundary?.chars < incomingChars;
        if ((hybridVoiceConversation || afterVoice) && voiceInputVersion !== transcriptVersion) unclassifiedSpeech = boundary;
        else speechBoundary = boundary;
      }
    },
    // Every incoming frame, including quiet ones.
    ...(v2 && { frame: v2.frame }),
    audio(now) {
      if (humanAt || voicemail) return;
      if (v2) {
        latestAudio = now;
        return v2.audio(now);
      }
      if (now - latestAudio >= SPEECH_GAP_MS) {
        audioTurn++;
        // Silence can no longer finalize a single answer once speech resumes.
        candidateAnswer = undefined;
        invitation = undefined;
      }
      if (now - latestAudio >= PICKUP_QUIET_MS) {
        unheardAt ||= now;
        soundAt = now;
      }
      latestAudio = now;
      recorded?.sound(now);
      revision++;
    },
    transcript(now, provider, streamSid, delta = "") {
      if (v2) {
        transport = { provider, streamSid, socket: provider.getWebSocket(call.callSid) };
        keypad.checkTransport();
        if (humanAt || voicemail) return;
        // A separator on its own says nothing about the speech being waited for.
        if (delta.trim()) latestText = now;
        return v2.transcript(delta, now);
      }
      if (auto) incomingChars += delta.length;
      if (humanAt || voicemail) return;
      recorded?.hear(delta, now);
      if (!delta.trim()) {
        if ((auto || (navigate && !sequence)) && spoken) spoken = (spoken + delta).slice(-4000);
        if (auto && autoHistory) autoHistory = (autoHistory + delta).slice(-4000);
        if (heldPress) heldPress.added += delta;
        return;
      }
      if (auto) {
        if (now - latestText > 8000 && (!menuActive || now - latestAudio > 8000)) {
          if (information && attemptedOptions.length) {
            routeHistory = (routeHistory + autoHistory).slice(-4000);
            generation++;
          }
          spoken = "";
          resetMenu();
        }
        autoHistory = (autoHistory + delta).slice(-4000);
        if (heldPress) heldPress.added += delta;
        if (menuActive && used < requestLimit) machineUntil = now + 15000;
      }
      draining = false;
      if (auto && !spoken) {
        // A muted reply stays owed until a fresh one starts or a new route opens.
        replyDelivered = false;
      }
      if (!observeAfter) observeAfter = now + OBSERVE_INTERVAL_MS;
      latestText = now;
      unheardAt = unansweredAt = 0;
      // The menu said something. Choose again from what it says now.
      pendingPress = undefined;
      if (routing) {
        candidateAnswer = undefined;
        transcriptTurn = audioTurn;
        newest = spoken ? delta : undefined;
        if (!spoken || considered === transcriptVersion || considered === -1) nextRouteAt = now + 500;
      }
      spoken = (spoken + delta).slice(-4000);
      transcriptVersion++;
      // Release a stale streaming request promptly so the complete turn can run.
      earlyController?.abort();
      transport = { provider, streamSid, socket: provider.getWebSocket(call.callSid) };
      keypad.checkTransport();
      revision++;
      // An option just ended. The next words may leave it unclear again.
      if (heldPress && !sendingHeld && heldPress.check(heldPress.added)) pressHeld(now);
      if (draft && now - draft.at >= 150 && !pending) {
        nextCheck = 0;
        this.tick(now);
      }
    },
    tick(now, lastAgentAudioAt = 0) {
      keypad.checkTransport();
      if (v2 && !humanAt) {
        if (personSince !== undefined) {
          if (isActive()) answerPerson();
          return null;
        }
        return v2.tick(now, transport) ?? (inquiry && !humanAt && isActive() ? answerVoicemail(now) : null);
      }
      if (ended) return ended;
      if (resumeHuman && now - lastMutedSpeech >= SPEECH_GAP_MS && isActive()) resumeLiveReply();
      if (draft && now - draft.at > 2500) draft = undefined;
      if (draining) {
        speakToVoicemail();
        return null;
      }
      if (auto && (humanAt || voicemail)) return null;
      if (recorded) {
        const playing = recordedPlaying(now);
        if (recorded.answer && playing && !this.pressing) return "hangup.recorded_answer";
        recorded.tick(now, playing);
      }
      if (pendingLoop) {
        if (isActive() && menuActive && (autoHistory === pendingLoop.text || sameMenuReplay(pendingLoop.text, autoHistory))) {
          // Audio can precede a transfer greeting. Start one bounded grace
          // period, never extend it for each packet of the same recording.
          if (latestAudio > pendingLoop.audio) {
            pendingLoop.deadline ??= now + QUIET_MS;
            if (now < pendingLoop.deadline) return null;
          }
          return "hangup.phone_menu_loop";
        }
        pendingLoop = undefined;
      }
      if (humanAt) {
        if ((!inquiry || wrongNumber) && (now - humanAt >= 8000 || (lastAgentAudioAt > humanAt && now - lastAgentAudioAt >= 2500))) {
          return endReason("human");
        }
        return null;
      }
      if (!auto && now - call.connectedAt >= (mode === "inspect" ? INSPECT_TIMEOUT_MS : NAVIGATION_TIMEOUT_MS)) return endReason("timeout");
      const quietMs = now - Math.max(latestAudio, latestText);
      checkPickup(now);
      // A check that may have heard a person settles first.
      if (pendingPress && !pending && !pickupPending && !maybePerson && quietMs >= SPEECH_ANSWER_MS &&
          (now - lastSpeech >= SPEECH_ANSWER_MS || now - unansweredAt >= SPEECH_ANSWER_LIMIT_MS)) pressPending();
      if (hangUpOnVoicemail && voicemailVersion === transcriptVersion &&
          quietMs >= (latestAudio > latestText ? VOICEMAIL_SOUND_QUIET_MS : VOICEMAIL_QUIET_MS)) {
        recordingReady = true;
        speakToVoicemail();
        return null;
      }
      if (quietMs >= QUIET_MS) observationController?.abort();
      if (routing && candidateAnswer && quietMs >= QUIET_MS && isActive()) {
        void apply({ action: "found" }, candidateAnswer, spoken);
        return ended;
      }
      if (heldPress && !sendingHeld) pressHeld(now);
      const quietCheck = routing && quietVersion === transcriptVersion && quietMs >= QUIET_MS;
      if (!isActive() || pending || !spoken.trim() || (considered === transcriptVersion && !quietCheck)) return null;
      if (routing) {
        routeTick(now, quietCheck);
        return null;
      }
      const listening = quietMs < QUIET_MS;
      const replay = auto && menuActive && transcriptVersion > detectedAtVersion ? menuReplay(autoHistory, menuQuotes) : undefined;
      const newCycle = replay && replay.cycle !== lastCycle;
      if (newCycle && !loopNoted) {
        onDecision("phone_menu.loop_detected");
        loopNoted = true;
      }
      // A preview may finish between incoming words. Recheck new text with
      // the full classifier even when there is never a quiet window.
      const autoListen = listening && auto && (menuActive || previewed);
      if (autoListen && (lastCheck === transcriptVersion || (!(endsOnLoop && (newCycle || replay?.complete)) && now < nextCheck))) return null;
      const preview = listening && auto && !autoListen;
      const streaming = listening && navigate && !sequence;
      if (listening && !streaming && !preview && !autoListen) return null;
      // Share the streaming budget across submenus. Reserve one final
      // read-only check beyond the cap for a continuously looping answer.
      const newReplay = streaming && toneQueued && !checkedAnswer && hasReturningPhrase(spoken, previousMenu);
      // A repeating submenu still needs a chance to route. Use the last
      // actionable slot first, then allow the extra read-only check.
      const lastRoute = newReplay && earlyTotal === MAX_EARLY_PER_CALL - 1;
      const answerOnly = newReplay && !lastRoute && earlyTotal <= MAX_EARLY_PER_CALL;
      const canObserve = streaming && !answerOnly && quietMs < EARLY_QUIET_MS &&
        observedVersion !== transcriptVersion && earlyTotal < MAX_EARLY_PER_CALL;
      const returning = canObserve && !checkedRepeat && hasReturningPhrase(spoken);
      // A short first option can be unrelated. Use one observation for it
      // without consuming the early check needed when the next option arrives.
      const shortOption = canObserve && !observedVersion && spoken.length < 96 &&
        now - latestText >= EARLY_STABLE_MS && /[.!?。！？]\s*$/u.test(spoken);
      const observe = canObserve && (lastRoute || returning || shortOption || (now >= observeAfter && spoken.length >= 96));
      const early = streaming && !observe && !answerOnly;
      if (answerOnly) {
        checkedAnswer = true;
        earlyTotal++;
      }
      if (observe) {
        observationController = new AbortController();
        if (returning) checkedRepeat = true;
        observedVersion = transcriptVersion;
        observeAfter = now + OBSERVE_INTERVAL_MS;
        earlyTotal++;
      } else if (early) {
        if (transcriptVersion === observedVersion || transcriptVersion === earlyVersion || earlyTotal >= MAX_EARLY_PER_CALL ||
            earlyThisMenu >= MAX_EARLY_PER_MENU || now - latestText < EARLY_STABLE_MS) return null;
        // Don't spend both checks on a fragmented introduction. Reserve the
        // last one for a short audio gap before the ordinary quiet window.
        const shortFollowUp = observedVersion && /[.!?。！？]\s*$/u.test(spoken);
        if ((earlyThisMenu || (spoken.length < 96 && !shortFollowUp)) && quietMs < EARLY_QUIET_MS) return null;
        earlyVersion = transcriptVersion;
        earlyThisMenu++;
        earlyTotal++;
        earlyController = new AbortController();
      }
      // A longer, ongoing announcement can pause output early. Never act on
      // a preview or consume the transcript needed for the quiet-turn check.
      if (preview && spoken.length < 96) return null;
      const destinationOnly = mode === "inspect" && attempts > 0;
      if (destinationOnly && pin) {
        const next = pinText(spoken);
        if (next && (pinText(firstMenu).includes(next) || next.endsWith(pinText(pin.prompt)))) {
          spoken = "";
          onDecision("phone_menu.repeated_announcement");
          return null;
        }
      }
      if (!listening) considered = transcriptVersion;
      const epoch = generation;
      const requestedRevision = revision;
      const requestedTurn = audioTurn;
      const requestedVersion = transcriptVersion;
      const requestedChars = incomingChars;
      const boundary = speechBoundary;
      const beforeSpeech = auto && voiceOffered && boundary?.chars < requestedChars ? boundary.text : undefined;
      const requestedTextAt = latestText;
      const history = autoHistory;
      const tried = auto && attemptedOptions.length ? [...attemptedOptions] : undefined;
      const audioAtRequest = latestAudio;
      const windowText = autoListen || replay ? history : spoken;
      // A replayed opening bounds the evidence window even without a pause.
      // It can only exclude text. It never grants permission to press.
      const opening = information && tried && !preview ? previousMenu?.trimStart().match(/^.+?[.!?。！？]/su)?.[0] : undefined;
      const currentMenu = text => {
        const start = opening?.length >= 8 ? text.indexOf(opening) : -1;
        return start > 0 ? text.slice(start) : text;
      };
      const transcript = currentMenu(windowText);
      // Earlier turns explain the failed route but cannot ground a new action.
      const routeContext = auto && information && tried && !preview
        ? { fallbackAvailable: !fallback, priorContext: (routeHistory + (history.endsWith(transcript) ? history.slice(0, -transcript.length) : "")).slice(-4000) }
        : undefined;
      const pass = observe && !previousMenu && repeatedPass(transcript);
      const inputText = pass ? pass.trim() : transcript;
      // A quiet check reads only the newest words. "Any other key" also depends
      // on the digits that this menu assigned before its last pause.
      const earlierMenu = auto && !preview && history.endsWith(inputText) &&
        history.slice(0, -inputText.length).trim() ? history.slice(0, -inputText.length) : undefined;
      const handoffContext = call.onHuman && history.endsWith(inputText)
        ? (routeHistory + history.slice(0, -inputText.length)).slice(-4000) : undefined;
      if (auto) {
        previewed = listening;
        lastCheck = requestedVersion;
        // Move only the first full check forward while the greeting is
        // still playing. Keep the normal cadence for confirmed menus.
        nextCheck = now + (preview && onVoicemail ? 2500 : AUTO_INTERVAL_MS);
        if (replay) lastCycle = replay.cycle;
        if (!listening) spoken = "";
      }
      // Keep the last automatic check read-only at the budget boundary.
      const readOnly = auto && used === requestLimit - 1;
      if (used >= requestLimit - (navigate && !sequence && !answerOnly ? 1 : 0)) {
        if (endsOnLoop && menuActive && replay?.complete) pendingLoop = { text: history, audio: latestText };
        return null;
      }
      const send = keypad.open(transport);
      const request = ++requestCount;
      // This check has heard more than the held choice. Until it answers, that choice can still go out.
      const olderHeld = heldPress, keysSent = attempts;
      // The invitation has already been selected. Revalidate it once with
      // the complete text, then fall back to normal classification on doubt.
      const confirmationQuote = autoListen ? draft?.quote : undefined;
      if (confirmationQuote) draft.quote = undefined;
      const source = answerOnly ? "answer" : destinationOnly ? "destination" : pin ? "exact" : preview ? "preview" : autoListen ? "continuous" : observe ? "observation" : early ? "early" : "model";
      onDecision("phone_menu.decision_requested", { request, mode, source });
      const thisCheck = pending = (async () => {
        let action = "unknown";
        let reason = "classifier_error";
        let proposal;
        try {
          let result;
          if (pin && !destinationOnly) {
            if (!matchesInspectionPin(transcript, pin)) {
              action = "wait";
              reason = "prompt_mismatch";
              return;
            }
            result = { action: "press", keys: pin.key, quote: pin.prompt };
          } else {
            result = await ask({ confirmationQuote, objective, mode, option, sequence, phoneNumber, handoffContext, afterKeypress: attempts > 0,
              allowVoicemail: Boolean(onVoicemail), transcript: inputText, destinationOnly, preview, early, observe, answerOnly, readOnly, continuous: autoListen, signal: (observationController ?? earlyController)?.signal,
              ...routeContext, earlierMenu, beforeSpeech, attemptedOptions: tried, previousMenu: previousMenu ?? (firstMenu || undefined) });
          }
          if (navigate && !sequence && !pin && result?.action === "press") {
            // Capture the selector's choice before a newer transcript can invalidate it.
            action = "press";
            proposal = { digit: result.keys };
          }
          if (auto && result?.action === "press") {
            action = "press";
            proposal = { digit: result.keys, route: result.route, inputMode: result.inputMode, afterSpeech: spokeOnMenu, verification: "not_run" };
          }
          if (!preview && heldPress === olderHeld) heldPress = undefined;
          // A held key went out while this check ran, so it read a menu that is behind us.
          if (generation !== epoch || (auto && (sendingHeld || keysSent !== attempts)) || (call.onHuman && humanAt)) { reason = "stale"; return; }
          // A menu-wide invitation can precede every relevant option. Retain
          // it even on wait. Earlier evidence may only restrict a later key.
          if (auto && (result?.inputMode === "both" || result?.inputMode === "voice") &&
              (requestedVersion === transcriptVersion || autoHistory.startsWith(history))) {
            voiceOffered = true;
            if (requestedVersion === transcriptVersion) voiceInputVersion = requestedVersion;
            if (unclassifiedSpeech) {
              speechBoundary = unclassifiedSpeech;
              unclassifiedSpeech = undefined;
            }
          }
          if (!preview && auto) invitation = undefined;
          if (auto && ["menu", "press"].includes(result?.action)) voiceOnly = result.inputMode === "voice";
          if (!preview && ["wait", "menu", "press"].includes(result?.action)) heardMachine = true;
          if (["press", "human", "wait", "stop", "voicemail", "found", "menu", "incomplete", "repeat", "candidate", "option_repeat", "conflict", "cycle"].includes(result?.action)) action = result.action;
          if (readOnly && action === "press") {
            reason = "limit";
            return;
          }
          const candidate = typeof result?.quote === "string" ? result.quote.trim() : "";
          // Only read-only answers have headroom beyond the 480-character prompt target.
          const limit = answerOnly && action === "found" ? 720 : 240;
          const quote = candidate && candidate.length <= limit && (source === "exact" || inputText.includes(candidate)) ? candidate : "";
          if (auto && quote && ["press", "menu"].includes(action)) menuQuotes.add(quote);
          if (proposal && history.endsWith(inputText)) proposal.option_span = evidenceSpan(inputText, quote, requestedChars);
          // A menu can outrun every check, so none is current enough to confirm
          // it. Earlier evidence cannot press a key, but it does show a machine.
          if (auto && !preview && requestedRevision !== revision && quote && ["press", "menu"].includes(action) &&
              result.inputMode === "keypad" && !hybridVoiceConversation && autoHistory.startsWith(history) &&
              isActive() && !ended && !humanAt && !voicemail && !prepared && !recordingReady) expectMachine();
          // Later audio cannot erase an answer already in the request snapshot.
          // Actions such as keypresses still require a current prompt.
          const recordedAnswer = navigate && !early && action === "found" && Boolean(quote);
          const stale = () => !isActive() || ended || humanAt || voicemail ||
            (!recordedAnswer && (early ? requestedVersion !== transcriptVersion : requestedRevision !== revision));
          if (preview) {
            // Continuing audio is expected. A new transcript may be a greeting.
            if (action === "menu" && quote && requestedVersion === transcriptVersion &&
                isActive() && !ended && !humanAt && !voicemail) {
              confirmMenu(requestedVersion, false);
              lastCheck = 0;
              reason = "menu";
            } else reason = "wait";
            return;
          }
          // Only recorded navigation has an enforcing verifier.
          const audit = async (cycle = false, continuation = "") => {
            if (!quote || typeof result.keys !== "string" || !/^[0-9]$/.test(result.keys) ||
                !groundedOption(inputText, quote)) return "ungrounded";
            if (used >= requestLimit) return "limit";
            const check = await ask({ objective, mode, transcript: inputText + continuation, continuation, verifyRoute: true,
              previousMenu, attemptedOptions: tried, verifyCycle: cycle, previousCandidate: provisional?.quote,
              afterKeypress: attempts > 0, signal: (observationController ?? earlyController)?.signal });
            if (epoch !== generation) return "stale";
            if (check?.action === "conflict") return "conflict";
            if (continuation && check?.sameMenu !== true) return "route_rejected";
            if (!["public_information", "department"].includes(check?.action) ||
                check.keys !== result.keys || check.quote !== quote) return "route_rejected";
            const destination = typeof check.destination === "string" ? check.destination.trim() : "";
            if (!/\p{L}/u.test(destination) || !quote.includes(destination) || menuText(destination) === menuText(quote)) return "ungrounded";
            if (!consistentMapping(quote, destination, result.keys) ||
                (observe && action !== "press" && !consistentMapping(result.evidence, destination, result.keys))) return "route_rejected";
            return null;
          };

          const automaticPress = (evidence, sender = send) => {
            if (typeof result.keys !== "string" || !/^[0-9]$/.test(result.keys) ||
                !groundedOption(evidence, quote)) return "ungrounded";
            confirmMenu(requestedVersion);
            if (routeContext && (!["direct", "fallback"].includes(result.route) ||
                (result.route === "fallback" && !routeContext.fallbackAvailable))) return "route_rejected";
            const destination = typeof result.destination === "string" ? result.destination.trim() : "";
            if (!/\p{L}/u.test(destination) || !quote.includes(destination) ||
                menuText(destination) === menuText(quote)) return "ungrounded";
            if (!consistentPrintedKey(quote, result.keys)) return "route_rejected";
            if (proposal.option_span) proposal.selector_destination_span = evidenceSpan(quote, destination, proposal.option_span[1]);
            // On a menu that takes speech, our words may already have picked an option, and a key
            // would then land in the next menu. Hearing the option again since, or no answer at
            // all, shows that this menu is still waiting.
            const takesSpeech = result.inputMode !== "keypad" || (voiceOffered && !(beforeSpeech && result.newSubmenu === true));
            if (spokeOnMenu && takesSpeech &&
                !(lastSpeechChars < requestedChars && groundedOption(inputText.slice(lastSpeechChars - requestedChars), quote))) {
              // Newer words get their own check.
              if (requestedVersion !== transcriptVersion) return "stale";
              pendingPress = { result, quote, evidence, destination, proposal, epoch, request, at: Date.now() };
              return "speech_pending";
            }
            return apply(result, quote, evidence, { destination, send: sender });
          };
          if (observe) {
            if (observationController.signal.aborted || !isActive() || ended || humanAt || voicemail) {
              reason = "stale";
              return;
            }
            if (action === "human" && requestedVersion === transcriptVersion) {
              ended = endReason("stopped");
              reason = "human";
              return;
            }
            if (action === "conflict" || action === "repeat") {
              considered = requestedVersion;
              provisional = undefined;
              reason = action;
              return;
            }
            if (action === "candidate") {
              if (quote && typeof result.keys === "string" && /^[1-9]$/.test(result.keys)) {
                provisional = { quote };
                reason = action;
              } else reason = "ungrounded";
              return;
            }
            if (!["press", "option_repeat", "cycle"].includes(action)) {
              reason = "wait";
              return;
            }
            const direct = action === "press";
            const fresh = () => direct && requestedVersion === transcriptVersion &&
              canPressEarly(inputText, quote);
            const replay = () => pass ? spoken.startsWith(transcript) && continuesPass(pass, spoken) &&
              canPressEarly(inputText, quote) && (direct ||
                confirmedCycle(transcript, spoken, quote, result.evidence, result.keys))
              : confirmedCycle(transcript, spoken, quote, direct ? quote : result.evidence, result.keys);
            // The selector may finish during the next option. Let the existing
            // verifier examine that suffix, never an unseen or replayed menu.
            const continuation = direct && !pass && requestedVersion !== transcriptVersion &&
              spoken.startsWith(transcript) && canPressEarly(inputText, quote) && groundedOption(spoken, quote) && !hasReturningPhrase(spoken)
              ? spoken.slice(transcript.length) : "";
            if (!quote || typeof result.keys !== "string" || !/^[1-9]$/.test(result.keys) || (!continuation && !fresh() && !replay())) {
              if (action === "option_repeat" && quote) provisional = { quote };
              reason = !quote || requestedVersion === transcriptVersion ? "ungrounded" : "stale";
              return;
            }
            const requireCycle = !continuation && !pass && !fresh();
            const auditVersion = transcriptVersion;
            const rejection = await audit(requireCycle, continuation);
            if (observationController.signal.aborted || !isActive() || ended || humanAt || voicemail ||
                (continuation ? auditVersion !== transcriptVersion : !fresh() && (!(pass || requireCycle) || !replay()))) {
              reason = "stale";
              return;
            }
            if (rejection) {
              reason = rejection;
              if (reason === "conflict") considered = requestedVersion;
              return;
            }
            reason = await apply({ action: "press", keys: result.keys }, quote, transcript + continuation, { send });
            return;
          }
          if (auto && (autoListen || requestedRevision !== revision) && action === "press" && quote) {
            // The menu kept going while the choice was made. That alone is no reason to drop it.
            const latest = autoHistory;
            const chars = incomingChars - requestedChars;
            const added = chars > 0 ? latest.slice(-chars) : "";
            if (!isActive() || ended || humanAt || voicemail || epoch !== generation) {
              reason = "stale";
              return;
            }
            if (attemptedOptions.some(text => menuText(text) === menuText(quote))) {
              confirmMenu(requestedVersion);
              reason = "duplicate";
              return;
            }
            // "Any other key" depends on the options still to come. Wait until the
            // menu starts over, or for the ordinary check after a pause.
            if (result.impliedKey === true && !menuRestarted(history, quote)) {
              confirmMenu(requestedVersion);
              reason = "incomplete";
              return;
            }
            // Punctuation is a transcription detail. The quote must show its key, and a comma
            // or key right after it means a part is missing.
            const quotedAt = inputText.indexOf(quote);
            const after = inputText.slice(quotedAt + quote.length);
            const punctuated = canPressEarly(inputText, quote);
            const complete = groundedOption(inputText, quote) && quotesKey(inputText, quotedAt, quotedAt + quote.length);
            const readPast = complete && /^\s+\p{L}/u.test(after);
            // The last option has no words after it, and without punctuation it may not be finished.
            const last = complete && !punctuated && !after.trim();
            if (!punctuated && !readPast && !last) {
              reason = "stale";
              return;
            }
            const same = !chars;
            const check = words => {
              // Going back to an earlier menu leaves this one.
              if (returnsToMenu(previousMenu, inputText, words)) return false;
              // Or the menu has already repeated and goes on word for word, past another key.
              // With neither a key nor a long repeat, it could be a person whose greeting begins like the menu.
              const offered = stillOffered(inputText, quote, result.keys, words);
              if (offered === false) return false;
              if (playsAgain(history + words, quote)) return true;
              return ((offered || (announcedKeys(words).length > 0 && sameMenuReplay(history, history + words))) &&
                newToMenu(previousMenu, inputText, words)) || undefined;
            };
            const offered = check(added);
            if (offered === false) {
              reason = "stale";
              return;
            }
            const now = Date.now();
            const settled = now >= wordsDue(now);
            if ((offered && (settled || soundAt <= latestText)) || (same && (settled || (requestedRevision === revision && !last)))) {
              reason = await automaticPress(inputText);
              return;
            }
            // New sound may be a person, or more of the option. Its words will tell.
            confirmMenu(requestedVersion);
            heldPress = { added, check, epoch, request, proposal, at: now, press: sender => automaticPress(inputText, sender) };
            reason = "held";
            return;
          }
          if (answerOnly && action === "found" && !quote) {
            reason = "ungrounded";
            return;
          }
          if (auto && action === "menu" && quote && isActive() && !ended && !humanAt && !voicemail &&
              (requestedVersion === transcriptVersion || sameMenuReplay(history, autoHistory))) {
            reason = await apply(result, quote, transcript, { send });
            // Talking with a system that takes speech is a conversation, and it can end.
            if (["voice", "both"].includes(result.inputMode) && !listening &&
                !recordingReady && (!attempts || call.playedTone === attempts)) {
              if (!stale()) {
                voiceReplyRevision = revision;
                trackVoiceConversation();
              }
            }
            return;
          }
          if (auto && replay?.complete && ["wait", "incomplete"].includes(action) &&
              (history === autoHistory || sameMenuReplay(history, autoHistory))) {
            reason = "wait";
            return;
          }
          if (auto && action === "voicemail" && quote && onVoicemail && !recordingReady && !menuActive &&
              requestedTurn === audioTurn && latestAudio && Date.now() - latestAudio < SPEECH_GAP_MS &&
              isActive() && !humanAt && !ended && !voicemail) {
            invitation = { turn: requestedTurn, quote, at: now };
          }
          if (stale()) {
            if (auto && action === "voicemail" && quote && !menuActive && isActive() && !humanAt && !ended && !voicemail) {
              // Preparation alone cannot release speech. Without continuous
              // audio, ask again for current evidence on the next tick.
              if (!prepared && !recordingReady) {
                prepareVoicemail();
                if (!invitation) nextCheck = Date.now() + 500;
              } else if (recordingReady) nextCheck = 0;
            }
            // A beep during the check adds sound but no words. Classify the same greeting again.
            if (hangUpOnVoicemail && action === "voicemail" && quote && !listening && epoch === generation && isActive() && !humanAt) {
              spoken = (transcript + spoken).slice(-4000);
              considered = -1;
            }
            if (auto && !listening && action === "incomplete" && isActive() && !ended && !humanAt && !voicemail &&
                latestText - requestedTextAt <= 8000) spoken = (transcript + spoken).slice(-4000);
            reason = "stale";
            return;
          }
          if (answerOnly && (action !== "found" || !quote || menuText(previousMenu).includes(menuText(quote)))) {
            reason = action === "found" ? "ungrounded" : "wait";
            return;
          }
          if (navigate && previousMenu && action === "repeat") {
            considered = requestedVersion;
            reason = "repeat";
            return;
          }
          // Only a complete, independently checkable public route may bypass
          // the quiet window. All other results defer to normal navigation.
          if (early && (action !== "press" || !quote || typeof result.keys !== "string" ||
              !/^[1-9]$/.test(result.keys) || !canPressEarly(transcript, quote))) {
            reason = "deferred";
            return;
          }
          if (destinationOnly) {
            // No path back to keypad or speech after the inspection key.
            if (action === "repeat") spoken = "";
            else if (quote && (action === "menu" || action === "voicemail")) {
              ended = endReason(action === "menu" ? "complete" : "voicemail");
            } else if (action !== "incomplete") ended = endReason("stopped");
            reason = quote || ["repeat", "incomplete", "stop"].includes(action) ? action : "ungrounded";
            return;
          }
          if (auto && action === "press" && quote && attemptedOptions.some(text => menuText(text) === menuText(quote))) {
            confirmMenu(requestedVersion);
            reason = "duplicate";
            return;
          }
          if (auto && action === "press" && quote) {
            reason = await automaticPress(inputText);
            return;
          }
          if (navigate && !sequence && action === "press" && quote) {
            const rejection = await audit();
            if (stale() || earlyController?.signal.aborted) {
              reason = "stale";
              return;
            }
            if (rejection) {
              reason = rejection;
              return;
            }
          }
          // A receptionist can interrupt a recorded option within one transcript
          // delta. Recheck only a settled post-key turn, without keypad authority.
          if (auto && !listening && action === "incomplete" && attempts && call.playedTone === attempts && machineUntil > Date.now() &&
              !recordingReady && !prepared && !invitation && used < requestLimit) {
            // Quiet checks consumed spoken. Preserve its prefix while the model
            // listens for a greeting so a continuation can complete the option.
            spoken = transcript;
            // A slow early check may already be answering this exact question.
            // Do not issue a second request unless it failed.
            if (pickupPending && pickupVersion === requestedVersion) {
              const outcome = await pickupPending;
              if (stale() || epoch !== generation || recordingReady || prepared || invitation) {
                reason = "stale";
                return;
              }
              if (outcome === "wait") { reason = "incomplete"; return; }
            }
            const check = await ask({ mode, humanOnly: true, transcript: inputText, handoffContext });
            if (stale() || epoch !== generation || recordingReady || prepared || invitation) {
              reason = "stale";
              return;
            }
            const greeting = typeof check?.quote === "string" ? check.quote.trim() : "";
            if (check?.action === "human" && /\p{L}/u.test(greeting) && greeting.length <= 240 && inputText.trimEnd().endsWith(greeting)) {
              action = "human";
              reason = await apply(check, greeting, transcript);
              return;
            }
          }
          reason = await apply(result, quote, transcript, { send }) ?? (quote || action === "stop" ? action : "ungrounded");
        } catch {
          if (earlyController?.signal.aborted || observationController?.signal.aborted) reason = "stale";
          else if (isActive()) {
            failedVersion = requestedVersion;
            onDecision("phone_menu.decision_failed");
          }
        } finally {
          if (epoch === generation && endsOnLoop && menuActive && isActive() && !humanAt && !voicemail && replay?.complete &&
              (history === autoHistory || sameMenuReplay(history, autoHistory)) &&
              ["menu", "wait", "route_rejected", "duplicate", "conflict"].includes(reason)) {
            pendingLoop = { text: history, audio: audioAtRequest };
          }
          if (isActive() || voicemail || reason === "send_unconfirmed") onDecision("phone_menu.decision_result", {
            request, mode, source, action, reason, elapsedMs: Date.now() - now,
            ...(proposal && { proposal: menuProposal({ mode, action, proposal }) }),
          });
        }
      })().finally(() => {
        runningCheck = undefined;
        if (!sendingHeld) pending = undefined;
        earlyController = undefined;
        observationController = undefined;
        // A negative or stale confirmation can't decide who answered. Run
        // the normal classifier once on the latest words.
        if (confirmationQuote && epoch === generation && !voicemail && !humanAt && !ended && isActive()) {
          nextCheck = lastCheck = 0;
          this.tick(Date.now());
        }
      });
      runningCheck = thisCheck;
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
  const captured = events.find(({ evt }) => evt === "phone_menu.answer");
  const answer = captured?.answer;
  const navigated = Boolean(answer) && (has("hangup.menu_navigation_complete") || captured.source === "navigation_v2");
  const routeReached = navigated || has("hangup.menu_inspection_complete");
  const queued = events.filter(({ evt }) => evt === "phone_menu.tone_queued").length;
  const marks = events.filter(({ evt }) => evt === "phone_menu.playback_mark").length;
  const tonesVerified = (queued === 0 || marks >= queued) &&
    (captured?.source !== "navigation_v2" || captured.playbackConfirmed === true);
  const verified = routeReached && (navigated ? tonesVerified : marks > 0);
  // The answer was kept, but the closing check failed or left it in doubt.
  const unverified = verified && navigated && captured.verified === false;
  // Set only for a call without an answer. It labels the result and changes nothing on the call.
  const closed = !answer && !routeReached ? events.findLast(({ evt }) => evt === "phone_menu.office_closed") : undefined;
  const status = closed ? "closed" : unverified ? "answered_unverified" : verified ? "completed" : routeReached ? "partial" : "failed";
  const lost = events.findLast(({ evt }) => evt === "phone_menu.answer_discarded");
  const callSummary = closed
    ? "Reached an office that said it is closed. Call back when it is open." + (closed.message ? " It said: " + closed.message : "")
    : unverified
    ? "Navigated the recorded menu and captured an answer. The final checks put it in doubt or could not be completed, so it is not fully verified."
    : verified
    ? navigated ? "Navigated the recorded menu and captured the requested answer."
      : "Sent one menu key, confirmed its playback, captured the next announcement, and ended the call."
    : routeReached ? "Captured a later announcement and ended the call. Twilio did not confirm tone playback."
      : has("phone_menu.human_answered") ? "A live person answered. No automated route was verified."
        : (has("hangup.menu_inspection_timeout") || has("hangup.phone_menu_inquiry_timeout")) && queued
          ? "The call timed out after " + queued + " keypad actions without capturing the requested answer."
          : lost ? lost.reason === "error" ? "Heard a possible answer, but the check to confirm it failed."
            : "Heard a possible answer, but a later check did not support it."
            : queued && marks >= queued ? "Confirmed " + queued + " keypad action(s), but no usable answer was captured."
              : "The inspection ended without verifying a menu route.";
  return {
    outcome: { status, successful: unverified ? null : verified, source: "menu_inspection", reason: callSummary },
    custom_analysis_data: { status, call_summary: callSummary, recorded_answer: answer, ...(closed?.message && { callback_note: closed.message }) },
  };
}

// An inquiry that ended on a recording. The scored goals come from a separate
// reading of the transcript. They can hold the result back, but never delete an
// answer that the call itself confirmed.
export function recordedInquiryAnalysis(events, scored) {
  const heard = menuInspectionOutcome(events);
  if (!scored?.outcome) return { ...heard, ...scored };
  const { status } = heard.outcome;
  const source = "menu_inspection";
  let outcome = heard.outcome;
  // A closed notice can itself be the answer, such as when asking for the hours.
  if (status === "closed" && scored.outcome.successful) outcome = { ...scored.outcome, source };
  else if (status === "completed" && !scored.outcome.successful) {
    outcome = scored.outcome.status === "partial" ? { ...scored.outcome, source } : {
      status: "answered_unverified", successful: null, source,
      reason: "A recording gave an answer, but a second reading of the transcript did not find that it met the call goals.",
    };
  }
  return { ...scored, outcome, call_successful: outcome.successful, custom_analysis_data: {
    ...scored.custom_analysis_data, ...heard.custom_analysis_data, status: outcome.status,
    call_summary: scored.custom_analysis_data?.call_summary || outcome.reason,
  } };
}

export function inspectionAwareAnalysis(record) {
  if (record.analysis?.outcome?.source === "menu_inspection") return record.analysis;
  if (record.events?.some(({ evt, source }) => evt?.startsWith("hangup.menu_inspection_") || evt === "hangup.menu_navigation_complete" ||
    (evt === "phone_menu.answer" && source === "navigation_v2"))) {
    return menuInspectionOutcome(record.events);
  }
  return record.analysis;
}
