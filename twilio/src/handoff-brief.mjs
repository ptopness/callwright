// What the owner hears when their phone rings for a handoff. Twilio speaks it,
// so it starts as soon as they answer. Every handoff path uses the same prompt.
import twilio from "twilio";

const PRESS_KEY = "Press one to accept, or two to decline.";
// Offered only where the other person can be told before transcription starts.
const PRESS_KEY_TRANSCRIBE = "Press one to accept, two to decline, or three to accept with a transcript.";
// The owner asked for a transcript when the call was set up. Same length, so it adds no delay.
const PRESS_KEY_REQUESTED = "Press three to accept with the transcript you asked for, one to accept without it, or two to decline.";
export const TRANSCRIPTION_NOTICE = "This call is being transcribed.";
export const pressKeyLine = (transcribe, requested) => !transcribe ? PRESS_KEY : requested ? PRESS_KEY_REQUESTED : PRESS_KEY_TRANSCRIBE;
const clean = (value) => String(value || "").replace(/\s+/g, " ").trim();
const sentence = (value) => /[.!?]$/.test(value) ? value : value + ".";

export function ownerBrief({ source, label, evidence, screening } = {}) {
  const name = clean(label);
  if (source === "hybrid") return name ? sentence(`Callwright reached a person at ${name}`) : "Callwright reached a person for you.";
  if (screening) return `${sentence(`The caller says their name is ${screening.name}${screening.organization ? `, from ${clean(screening.organization)}` : ""}`)} ${sentence(`Reason for the call: ${screening.reason}`)}`;
  const note = clean(evidence);
  return sentence(`Callwright is connecting ${name || "an incoming caller"}`) + (note ? " " + sentence(note) : "");
}

export function ownerScreenTwiml({ brief, action, timeout = 4, transcribe = false, requested = false }) {
  const xml = new twilio.twiml.VoiceResponse();
  // By default # ends the gather without a digit, and the call would hang up.
  const gather = xml.gather({ input: "dtmf", numDigits: 1, finishOnKey: "", timeout, action });
  gather.say(brief);
  gather.say(pressKeyLine(transcribe, requested));
  xml.hangup();
  return xml.toString();
}
