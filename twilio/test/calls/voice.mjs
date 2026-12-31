// Stands in for the voice model. It speaks the lines saved with the case, at the
// moments the real one did, and does what Callwright tells it. Like the real one,
// it believes it said a line even when Callwright muted it.
import { FakeSocket, wordAudio } from "./line.mjs";

const CHARS_PER_SECOND = 15;
const REPLY_MS = 700;
const TICK_MS = 100;
const SILENCE = Buffer.alloc(TICK_MS * 8, 0xff).toString("base64");

export function createVoice({ script, clock, log }) {
  const said = [];             // every word it generated; the index is the word's number
  let queue = [], busyUntil = 0, opened = false, closed, waiting = new Set(), ticker;
  const wait = (ms, run) => { const timer = setTimeout(() => { waiting.delete(timer); run(); }, ms); waiting.add(timer); };

  const socket = new FakeSocket(message => {
    if (message.type === "session.start") {
      setTimeout(() => {
        socket.receive({ type: "session.started", session: { id: "sess_saved_call" } });
        ticker = setInterval(stream, TICK_MS);
      }, 200);
    } else if (message.type === "session.close") {
      stop();
      clearInterval(ticker);
      socket.receive({ type: "session.closed", session: { id: "sess_saved_call" } });
    } else if (message.type === "session.commentary.append") obey(message.content);
  });

  // The real stream never pauses: it sends silence between words.
  function stream() {
    if (clock.now() < busyUntil) return;
    const word = queue.shift();
    if (!word) return socket.receive({ type: "session.output_audio.delta", delta: SILENCE });
    const ms = Math.max(TICK_MS, Math.round((word.length + 1) / CHARS_PER_SECOND * 1000));
    const id = said.push({ text: word, at: clock.now() }) - 1;
    busyUntil = clock.now() + ms;
    socket.receive({ type: "session.output_audio.delta", delta: wordAudio(id, ms) });
    socket.receive({ type: "session.output_transcript.delta", delta: " " + word });
  }

  const speak = text => queue.push(...text.trim().split(/\s+/));
  function stop() { queue = []; for (const timer of waiting) clearTimeout(timer); waiting.clear(); }
  const open = () => { opened = true; speak(script.opening); };

  function obey(content) {
    log.push({ at: clock.now(), content });
    if (/^stop /i.test(content)) return stop();
    const line = content.match(/exactly[^:"“]*[:]? *["“]([^"”]+)["”]/i)?.[1] ?? content.match(/Say (?:exactly|only): (.+?) Then call end_call/)?.[1];
    if (/Then call end_call/.test(content)) { stop(); speak(line); return hangUpAfterwards(); }
    if (line) { stop(); opened = true; return speak(line); }
    if (/could not join the call/.test(content)) { stop(); speak("I'm sorry, the connection did not work. Thank you for holding."); return hangUpAfterwards(); }
    if (/live person (appears to have )?answered/i.test(content)) {
      // Already greeting this person: carry on, as it is told to.
      if (/do not repeat it/.test(content) && opened) return;
      stop();
      return wait(400, open);
    }
    if (/Say "Hello\?"/.test(content)) return speak(script.hello ?? "Hello?");
    // Rules about staying quiet, voicemail and later handoff steps need no words here.
  }

  function hangUpAfterwards() {
    const check = () => {
      if (queue.length || clock.now() < busyUntil) return wait(200, check);
      socket.receive({ type: "response.event", event: { type: "response.output_item.done", item: {
        type: "function_call", status: "completed", call_id: "call_end", name: "end_call", arguments: "{}" } } });
    };
    wait(200, check);
  }

  return {
    socket, said,
    wordText: id => said[id]?.text,
    // The other side finished saying something.
    onTurn({ visit, reply }) {
      if (closed) return;
      if (visit.step.kind !== "person") return;
      if (reply > 0) {
        const answer = visit.step.replies[reply - 1].agent;
        if (answer) wait(REPLY_MS, () => speak(answer));
        return;
      }
      if (visit.step.silent) return;
      wait(REPLY_MS, () => {
        if (!opened || visit.step.newPerson) open();
        else if (visit.again) speak(script.nudge);
      });
    },
    // Words the real voice said over a recording.
    overRecording(visit) {
      for (const { after, say } of visit.step.agentSays ?? []) if (visit.pass === 1) wait(after * 1000, () => speak(say));
    },
    close() { closed = true; stop(); clearInterval(ticker); },
  };
}
