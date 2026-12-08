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

function leaveMessage(message, deliver) {
  if (deliver) {
    return `Disclose that you're an AI assistant and say the actual message requested here: "${message}". ` +
      `${ADDRESS_RECIPIENT} Deliver the message itself, without adding private details. Speak once, then stop.`;
  }
  return `Leave one clear message, then stop talking. ${ADDRESS_RECIPIENT} Keep the full purpose, AI disclosure, and any callback details in this draft: "${message}"`;
}

export function voicemailInstruction(message, { deliver = false } = {}) {
  return `This is a voicemail. The greeting has finished and it is recording now. ${leaveMessage(message, deliver)} ${NO_SOUND_LABELS}`;
}

export function menuInstruction(message, { deliver = false } = {}) {
  return "This may be an automated phone menu or a voicemail greeting, not a person. " +
    "If it's a menu, listen quietly. Callwright will send a keypad tone if the menu offers the exact approved option. Never narrate a keypress or guess another option. " +
    "If it asks you to SAY an option, say it only if it is the approved option. If the menu repeats without an approved option, end the call. When a person answers, greet them and continue " +
    "normally. Only if you hear a beep or it asks you to leave a message, follow this instruction. " +
    `${leaveMessage(message, deliver)} ${NO_SOUND_LABELS}`;
}
