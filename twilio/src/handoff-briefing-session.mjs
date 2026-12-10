// A second GPT-Live session that speaks only to the owner. The caller's
// session stays on the caller's media stream and keeps that conversation going.
import WebSocket from "ws";

const LIVE_URL = "wss://api.openai.com/v1/live/sessions";

export function openPrivateBriefing({
  apiKey,
  model,
  voice,
  instruction,
  onAudio,
  onTranscript,
  onFailure,
  socketFactory = (url, options) => new WebSocket(url, options),
} = {}) {
  if (!apiKey || !model) {
    onFailure?.();
    return { close() {} };
  }
  let text = "";
  let closed = false;
  let failed = false;
  let ws;
  try {
    ws = socketFactory(LIVE_URL, { headers: { Authorization: `Bearer ${apiKey}` } });
  } catch {
    onFailure?.();
    return { close() {} };
  }
  const close = () => {
    if (closed) return;
    closed = true;
    try { ws.close(); } catch { /* already gone */ }
  };
  const fail = () => {
    if (closed || failed) return;
    failed = true;
    onFailure?.();
    close();
  };
  ws.on("open", () => {
    ws.send(JSON.stringify({
      type: "session.start",
      session: {
        model,
        instructions: instruction,
        audio: { format: { type: "audio/pcmu", rate: 8000 }, output: { voice: voice || "marin" } },
      },
    }));
  });
  ws.on("message", (raw) => {
    if (closed || failed) return;
    let event;
    try { event = JSON.parse(raw.toString()); } catch { return; }
    if (event.type === "session.started") {
      ws.send(JSON.stringify({
        type: "session.commentary.append",
        delegation_id: null,
        content: "Give the briefing now, in your own words, and end with the press-1 line.",
      }));
    } else if (event.type === "session.output_audio.delta" && typeof event.delta === "string") {
      onAudio?.(event.delta);
    } else if (event.type === "session.output_transcript.delta" && typeof event.delta === "string") {
      text += event.delta;
      onTranscript?.(text);
    } else if (event.type === "error") {
      fail();
    }
  });
  ws.on("error", () => fail());
  ws.on("close", () => {
    if (!closed) fail();
  });
  return { close };
}
