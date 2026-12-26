// What the owner hears when their phone rings for a handoff. Twilio speaks it,
// so it starts as soon as they answer. Every handoff path uses the same prompt.
import twilio from "twilio";

const PRESS_KEY = "Press one to accept, or two to decline.";
const clean = (value) => String(value || "").replace(/\s+/g, " ").trim();
const sentence = (value) => /[.!?]$/.test(value) ? value : value + ".";

export function ownerBrief({ source, label, evidence, screening } = {}) {
  const name = clean(label);
  if (source === "hybrid") return name ? sentence(`Callwright reached a person at ${name}`) : "Callwright reached a person for you.";
  if (screening) return `${sentence(`The caller says their name is ${screening.name}${screening.organization ? `, from ${clean(screening.organization)}` : ""}`)} ${sentence(`Reason for the call: ${screening.reason}`)}`;
  const note = clean(evidence);
  return sentence(`Callwright is connecting ${name || "an incoming caller"}`) + (note ? " " + sentence(note) : "");
}

export function ownerScreenTwiml({ brief, action, timeout = 4 }) {
  const xml = new twilio.twiml.VoiceResponse();
  // By default # ends the gather without a digit, and the call would hang up.
  xml.gather({ input: "dtmf", numDigits: 1, finishOnKey: "", timeout, action }).say(brief + " " + PRESS_KEY);
  xml.hangup();
  return xml.toString();
}
