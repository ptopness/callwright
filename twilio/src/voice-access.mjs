// Ask OpenAI for a voice session before dialing. On 2026-12-30 a rejected key was only
// noticed when the business answered, and the call dropped on them a second later.
// Opening the same socket the call will use is free: nothing starts until session.start.
const GPT_LIVE_URL = "wss://api.openai.com/v1/live/sessions";

function problem(error) {
  const status = Number(/server response: (\d{3})/.exec(error?.message)?.[1]) || null;
  if (status === 401) return { final: true, reason: "OpenAI rejected the server's API key. It may have expired or been revoked. Replace OPENAI_API_KEY on the server, then try again." };
  if (status === 403) return { final: true, reason: "OpenAI doesn't allow the server's API key to use the voice model. Check the key's permissions and project." };
  if (status === 429) return { final: false, reason: "OpenAI is refusing new voice sessions for this account. Check its credit, spending limit and rate limits." };
  return { final: false, reason: status ? `OpenAI's voice service answered with an error (${status}). Try again in a few minutes.` : "OpenAI's voice service couldn't be reached. Try again in a few minutes." };
}

async function openOnce(open, apiKey, timeoutMs) {
  let timer, late = false;
  const socket = open(GPT_LIVE_URL, { Authorization: `Bearer ${apiKey}` }).then((ws) => {
    if (late) ws.close();
    return ws;
  });
  socket.catch(() => {});   // a failure after the timeout is already reported
  try {
    const ws = await Promise.race([socket, new Promise((_, reject) => {
      timer = setTimeout(() => { late = true; reject(new Error("timed out")); }, timeoutMs);
    })]);
    ws.close();
  } finally { clearTimeout(timer); }
}

// Resolves when a voice session can be opened, and otherwise throws what to tell the user.
// A refused key is final. Anything else gets a second try.
export async function assertVoiceAccess({ open, apiKey, timeoutMs = 5000, retryMs = 500 }) {
  for (let attempt = 1; ; attempt++) {
    try { return await openOnce(open, apiKey, timeoutMs); }
    catch (error) {
      const { final, reason } = problem(error);
      if (final || attempt === 2) throw new Error(`Not dialed, so nobody's phone rang. ${reason}`);
      await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
  }
}
