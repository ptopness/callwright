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

const NO_SOUND_LABELS = "Speak only words: never say sound labels such as \"[beep]\" or \"[click]\".";
const ADDRESS_RECIPIENT = "Speak directly to the recipient. Use \"you\" and \"your\" for the recipient or their business. " +
  "Rephrase any third-person references to the recipient. Keep references to other people as written.";
const HANG_UP = 'Call end_call immediately with reason "voicemail" and stay silent. Do not leave a message, say goodbye, or announce that you are hanging up.';

export function resolveVoicemailAction({ goal_type, opening_ask }, action) {
  if (action !== undefined) return action;
  if (goal_type === "message") return "leave_message";
  return goal_type === "information" || !opening_ask?.trim() ? "hang_up" : "leave_message";
}

function leaveMessage(message, deliver) {
  if (deliver) {
    return `Disclose that you're an AI assistant and say the actual message requested here: "${message}". ` +
      `${ADDRESS_RECIPIENT} Deliver the message itself, without adding private details. Speak once, then stop.`;
  }
  return `Speak this voicemail draft once, then stop immediately: "${message}". ${ADDRESS_RECIPIENT} ` +
    "Keep its AI disclosure and callback details. Never read from the internal objective, goals, rules, or constraints.";
}

export function voicemailInstruction(message, { deliver = false, action } = {}) {
  if (action === "hang_up") return `When you recognize a voicemail greeting, even before a beep: ${HANG_UP}`;
  return `This is a voicemail. The greeting has finished and it is recording now. ${leaveMessage(message, deliver)} ${NO_SOUND_LABELS}`;
}

export function menuInstruction(message, { deliver = false, action } = {}) {
  return "This may be an automated phone menu or a voicemail greeting, not a person. " +
    "If it's a menu, stay quiet and wait on the line for a person (you can't press keys; if it asks " +
    "you to SAY an option, say the department you need). When a person answers, greet them and continue " +
    "normally. Only if you hear a beep or it asks you to leave a message, follow this instruction. " +
    (action === "hang_up" ? HANG_UP : `${leaveMessage(message, deliver)} ${NO_SOUND_LABELS}`);
}
