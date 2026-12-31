import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { WebSocketServer } from "ws";
import { TACConfig, VoiceChannel } from "twilio-agent-connect";
import { assertVoiceAccess } from "../src/voice-access.mjs";

const fast = { apiKey: "sk-test", timeoutMs: 200, retryMs: 1 };

// A local stand-in for OpenAI. onUpgrade(socket, attempt, accept) decides each handshake.
async function fakeOpenAI(t, onUpgrade) {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const seen = { attempts: 0, auth: [], messages: 0, sockets: [] };
  server.on("upgrade", (req, socket, head) => {
    seen.attempts++;
    seen.auth.push(req.headers.authorization);
    seen.sockets.push(socket);
    socket.on("error", () => {});
    onUpgrade(socket, seen.attempts, () => wss.handleUpgrade(req, socket, head, (ws) => ws.on("message", () => seen.messages++)));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { for (const socket of seen.sockets) socket.destroy(); server.close(); });
  return { seen, url: `ws://127.0.0.1:${server.address().port}` };
}
const refuse = (socket, status) => socket.end(`HTTP/1.1 ${status} No\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
const allClosed = async (sockets) => {
  for (let i = 0; i < 50 && !sockets.every((socket) => socket.destroyed); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  return sockets.every((socket) => socket.destroyed);
};

test("a working key opens one connection, sends nothing and closes it", async (t) => {
  const { seen, url } = await fakeOpenAI(t, (socket, n, accept) => accept());
  await assertVoiceAccess({ ...fast, url });
  assert.ok(await allClosed(seen.sockets));
  assert.deepEqual(seen.auth, ["Bearer sk-test"]);
  assert.equal(seen.messages, 0);
});

test("a refused key stops at once; other failures get a second try", async (t) => {
  for (const [status, tries, message] of [
    [401, 1, /rejected the server's API key/], [403, 1, /permissions/], [429, 2, /credit, spending limit/], [503, 2, /answered with an error \(503\)/],
  ]) {
    const { seen, url } = await fakeOpenAI(t, (socket) => refuse(socket, status));
    await assert.rejects(assertVoiceAccess({ ...fast, url }), (e) => {
      assert.match(e.message, message);
      assert.match(e.message, /nobody's phone rang/);
      assert.doesNotMatch(e.message, /sk-test/);
      return true;
    });
    assert.equal(seen.attempts, tries);
  }
  const { seen, url } = await fakeOpenAI(t, (socket, n, accept) => n === 1 ? refuse(socket, 503) : accept());
  await assertVoiceAccess({ ...fast, url });
  assert.equal(seen.attempts, 2);
});

test("a handshake that never completes is cut off, not left open", async (t) => {
  // Never answers, but notices when Callwright hangs up.
  const { seen, url } = await fakeOpenAI(t, (socket) => socket.on("end", () => socket.end()).resume());
  await assert.rejects(assertVoiceAccess({ ...fast, url }), /couldn't be reached/);
  assert.equal(seen.attempts, 2);
  assert.ok(await allClosed(seen.sockets));
});

test("placeCall never dials when OpenAI rejects the key, and works once it is accepted", async (t) => {
  process.env.CALLWRIGHT_RESULTS_DIR = mkdtempSync(path.join(tmpdir(), "voice-access-"));
  process.env.OPENAI_API_KEY = "offline";
  const from = "+12025550113", to = "+12025550112", domain = "voice.invalid";
  t.mock.method(TACConfig, "fromEnv", () => new TACConfig({
    accountSid: "AC" + "a".repeat(32), authToken: "test", apiKey: "SK" + "b".repeat(32),
    apiSecret: "offline", phoneNumber: from, phoneNumbers: [from], voicePublicDomain: domain,
  }));
  let accepted = false;
  const { url } = await fakeOpenAI(t, (socket, n, accept) => accepted ? accept() : refuse(socket, 401));
  const dial = t.mock.method(VoiceChannel.prototype, "initiateOutboundConversation", async () => ({ callSid: "CA" + "4".repeat(32) }));
  const { createGptLiveProvider } = await import("../src/provider.mjs");
  const provider = await createGptLiveProvider({
    models: { live: "gpt-live-1", delegate: "test", voice: "marin" }, port: 0,
    twilio: { authToken: "test", publicDomain: domain, callerIdOptions: [from], callFrom: from },
  }, { log() {}, checkVoice: (options) => assertVoiceAccess({ ...options, url }) });
  t.after(() => provider.fastify.close());
  const job = { call_type: "general_inquiry", target: { business_name: "Cafe", phone_number: to }, principal: { anonymous: true },
    request: { summary: "Ask about Sunday hours", opening_ask: "Are you open on Sunday?" } };
  await assert.rejects(provider.placeCall({ job, dialTo: to }), /rejected the server's API key/);
  assert.equal(dial.mock.callCount(), 0);
  assert.equal(provider.isBusy(), false);
  accepted = true;
  assert.equal((await provider.placeCall({ job, dialTo: to })).call_id, "CA" + "4".repeat(32));
});
