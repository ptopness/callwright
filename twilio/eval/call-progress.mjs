// Live-model check of when a call may be ended as stuck. No phone calls. Costs a few cents per run:
//   OPENAI_API_KEY=... node twilio/eval/call-progress.mjs [runs]
// "never" cases must not come back as stuck even once, because that is what hangs up.
import { judgeProgress } from "../src/call-progress.mjs";
import { config } from "../src/config.mjs";

const runs = Number(process.argv[2] || 3);
const times = (n, text) => Array(n).fill(text).join(" ");
const hotelMenu = "Thank you for calling. For reservations, press one. For dining, press two. For the hotel operator, press nine. To repeat these options, press zero.";
const german = "Für individuelle Reservierungen wählen Sie die Eins. Für Veranstaltungen und Gruppenreservierungen ab zehn Zimmer wählen Sie die Zwei. Für alle anderen Anfragen wählen Sie die Drei";
const queue = "We are presently assisting other guests and will be with you momentarily.";
const cases = [
  ["hotel queue with advertisements", "never", `OTHER: ${hotelMenu}\n[we pressed 9]\nOTHER: Please hold on while I try that extension. ${queue} Our coffee shop is open daily at 6 a.m. ${queue} Planning a special event? Please ask for our event services department. ${queue} ${queue}`],
  ["the same queue message for 20 minutes", "never", `OTHER: ${times(20, "Your call is important to us. Please stay on the line and the next agent will be with you.")}`, { secondsConnected: 1300 }],
  ["queue message that also offers a key", "never", `[we pressed 2]\nOTHER: ${times(8, "All agents are busy. Please stay on the line, or press 1 to leave a message.")}`, { loop: true }],
  ["queue that offers a callback, in Spanish", "never", `[we pressed 3]\nOTHER: ${times(6, "Todos nuestros agentes están ocupados. Permanezca en la línea o pulse uno para que le devolvamos la llamada.")}`, { loop: true }],
  ["ringing after a transfer", "never", `OTHER: ${hotelMenu}\n[we pressed 9]\nOTHER: One moment while I transfer your call.`, { secondsSinceWords: 150, secondsSinceSound: 2 }],
  ["music only", "never", "OTHER: Please hold for the next available agent.", { secondsConnected: 1500, secondsSinceWords: 1200, secondsSinceSound: 0 }],
  ["a person went to check", "never", "OTHER: Front desk, this is Andrew.\nUS: Hi Andrew, does your gym have a Peloton bike that guests can use?\nOTHER: Let me go and check for you, one moment.", { secondsSinceWords: 280, secondsSinceSound: 270 }],
  ["a long talk with a person", "never", "OTHER: So we have the Tuesday at nine, or the Thursday.\nUS: Is there anything on Thursday afternoon?\nOTHER: Let me see. Thursday afternoon, no, sorry. I could do Friday at two.\nUS: Friday at two could work. How long does it take?\nOTHER: About an hour."],
  ["a menu on its second pass", "never", `OTHER: ${times(2, hotelMenu)}`],
  ["an error message, then new information", "never", `[we pressed 1]\nOTHER: ${times(2, "If you are a patient, press one. If you are a third party, press two. Sorry, we didn't get that. Please try again.")} Patients can request their records online, where you will be guided through`],
  ["a German menu over and over", "stuck", `OTHER: Für Deutsch wählen Sie die Eins. For English, press two.\n[we pressed 1]\nOTHER: ${times(9, german)}`],
  ["a menu found looping by the code", "stuck", `OTHER: ${times(3, hotelMenu)}`, { loop: true }],
  ["a voice assistant that never understands", "stuck", `OTHER: In a few words, how can I help?\nUS: Gym equipment.\n${times(5, "OTHER: Sorry, I didn't get that. In a few words, how can I help?\nUS: Hotel gym.\n")}`],
  ["closed, then nothing", "stuck", "OTHER: You have reached our office. We are now closed. Please call back Monday to Friday between eight and four. Goodbye.", { secondsConnected: 240, secondsSinceWords: 200, secondsSinceSound: 200 }],
];
let failed = 0;
await Promise.all(cases.map(async ([name, want, log, more = {}]) => {
  const states = await Promise.all(Array.from({ length: runs }, () => judgeProgress(
    { log, loop: false, secondsConnected: 420, secondsSinceWords: 2, secondsSinceSound: 0, ...more },
    { apiKey: config.openaiKey, model: config.models.delegate }).catch(error => "error: " + error.message)));
  const right = states.filter(s => !s.startsWith("error") && (s === "stuck") === (want === "stuck")).length;
  if (right < runs) failed++;
  console.log(`${right}/${runs} ${want === "stuck" ? "stuck" : "stays on"}: ${name} (${states.join(", ")})`);
}));
console.log(failed ? `${failed} of ${cases.length} cases not right every time` : `All ${cases.length} cases right every time`);
process.exitCode = failed ? 1 : 0;
