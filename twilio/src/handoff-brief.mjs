// What the owner hears when their phone rings for a handoff. Twilio speaks it,
// so it starts as soon as they answer. Every incoming handoff uses the same prompt.
// A call the owner asked for (connect_on_human) has none. They are connected at once.
import twilio from "twilio";

const PRESS_KEY = "Press one to accept, or two to decline.";
// Used where the other person can be told before transcription starts.
const PRESS_KEY_TRANSCRIBE = "Press one to accept with a transcript, two to decline, or three to accept without one.";
export const TRANSCRIPTION_NOTICE = "This call is being transcribed.";
export const pressKeyLine = (transcribe) => transcribe ? PRESS_KEY_TRANSCRIBE : PRESS_KEY;
const clean = (value) => String(value || "").replace(/\s+/g, " ").trim();
const sentence = (value) => /[.!?]$/.test(value) ? value : value + ".";

export function ownerBrief({ label, evidence, screening } = {}) {
  const name = clean(label);
  if (screening) return `${sentence(`The caller says their name is ${screening.name}${screening.organization ? `, from ${clean(screening.organization)}` : ""}`)} ${sentence(`Reason for the call: ${screening.reason}`)}`;
  const note = clean(evidence);
  return sentence(`Callwright is connecting ${name || "an incoming caller"}`) + (note ? " " + sentence(note) : "");
}

export function ownerScreenTwiml({ brief, action, timeout = 4, transcribe = false }) {
  const xml = new twilio.twiml.VoiceResponse();
  // By default # ends the gather without a digit, and the call would hang up.
  const gather = xml.gather({ input: "dtmf", numDigits: 1, finishOnKey: "", timeout, action });
  if (brief) gather.say(brief);
  gather.say(pressKeyLine(transcribe));
  xml.hangup();
  return xml.toString();
}
