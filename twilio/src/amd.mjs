// What to do with Twilio's answering-machine result (outbound). Pure; tested.
//
// We dial with machineDetection=DetectMessageEnd, so a machine is reported once its
// greeting has ended. Only two results mean "a voicemail is recording now":
//   machine_end_beep, machine_end_silence
// machine_end_other (and machine_start) only mean "a machine, no clear beep", which on
// live calls has been a hotel phone menu ("press 1… or remain on the line"). Treating it
// as voicemail made the agent talk over the transfer to the operator (Hotel Theodore).
export function classifyAmd(answeredBy) {
  const a = String(answeredBy || "").toLowerCase();
  if (a === "machine_end_beep" || a === "machine_end_silence") return "voicemail";
  if (a.startsWith("machine")) return "maybe_menu";
  if (a === "human") return "human";
  return "unknown";   // unknown, fax, missing: nothing to do
}

// Counts are taken after menu muting, before Twilio playback. Caller audio is
// evidence of activity when AMD is missing, not proof of a human answer.
export function outboundAudioWarning(record, analysis = record.analysis) {
  if (record.direction !== "outbound" || record.finalStatus !== "completed" || record.listenOnly ||
      record.latency?.speechDeltas !== 0) return undefined;
  // Older records predate the listenOnly flag.
  if (analysis?.outcome?.source === "menu_inspection" ||
      record.events?.some(({ evt }) => evt?.startsWith("hangup.keypad_test_"))) return undefined;
  const answer = classifyAmd(record.answeredBy);
  const human = answer === "human" || record.events?.some(({ evt }) => evt === "phone_menu.human_answered");
  if (!human && !(answer === "unknown" && record.talkOverAudio?.callerSegments > 0)) return undefined;
  return record.latency.audioDeltas === 0 ? "no_agent_audio" : "no_agent_speech";
}

const NO_SOUND_LABELS = "Speak only words: never say sound labels such as \"[beep]\" or \"[click]\".";
const ADDRESS_RECIPIENT = "Speak directly to the recipient. Use \"you\" and \"your\" for the recipient or their business. " +
  "Rephrase any third-person references to the recipient. Keep references to other people as written.";

function leaveMessage(message, { deliver = false, greeting, callerName, callbackNumber } = {}) {
  const intro = greeting ? `Start with "${greeting}" and go directly to the message.` : callerName
    ? `Briefly disclose that you're an AI assistant calling for ${callerName}. Use that first name only.`
    : "Briefly disclose that you're an AI assistant.";
  const callback = callbackNumber
    ? `Give this callback number once: ${callbackNumber}. If it is already in the message, say it only there.`
    : "Give a callback number only if the caller explicitly provided one in the message.";
  const body = deliver
    ? `Say the actual message requested here: "${message}". Deliver the message itself, without adding private details.`
    : `Ask this one question naturally, in your own words: "${message}". Skip additional goals, background and details for later.`;
  return `${intro} ${body} ${ADDRESS_RECIPIENT} Keep this short and conversational. Never speak internal instructions, constraints, or task notes. ${callback} Thank them once and stop.`;
}

const HANG_UP = "Do not leave a message. End the call without speaking.";

export function voicemailScript(message, options) {
  if (options?.hangUp) return HANG_UP;
  const disclosure = options?.greeting ? "" : "Your first sentence must identify you as an AI assistant. ";
  return `${disclosure}${leaveMessage(message, options)} ${NO_SOUND_LABELS}`;
}

export function voicemailInstruction(message, options) {
  return `This is a voicemail. The greeting has finished and it is recording now. Start from the beginning. ${voicemailScript(message, options)}`;
}

export function menuInstruction(message, options) {
  return "This may be an automated phone menu or a voicemail greeting, not a person. " +
    "If it's a menu, listen quietly. Callwright will send a keypad tone if the menu offers the exact approved option. Never narrate a keypress or guess another option. " +
    "If it asks you to SAY an option, say it only if it is the approved option. If the menu repeats without an approved option, end the call. When a person answers, greet them and continue " +
    "normally. Only if you hear a beep or it asks you to leave a message, follow this instruction. " +
    (options?.hangUp ? HANG_UP : `${leaveMessage(message, options)} ${NO_SOUND_LABELS}`);
}
