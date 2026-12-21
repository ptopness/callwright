import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const html = readFileSync(new URL("../src/live-transcript.html", import.meta.url), "utf8");

function card() {
  const nodes = {}, handlers = {}, messages = [];
  function element() {
    return {
      textContent: "", hidden: true, children: [],
      append(...items) { this.children.push(...items); },
      replaceChildren(...items) { this.children = items; },
      addEventListener(name, cb) { this[name] = cb; },
    };
  }
  const parent = { postMessage(msg) { messages.push(msg); } };
  const window = { parent, addEventListener(k, fn) { handlers[k] = fn; } };
  const document = {
    getElementById(id) { return nodes[id] ??= element(); },
    createElement: element, createTextNode: s => s, body: {}, documentElement: {},
  };
  const context = vm.createContext({ window, document, setTimeout: () => 1, clearTimeout() {},
    ResizeObserver: class { observe() {} disconnect() {} } });
  vm.runInContext(html.split("<script>")[1].split("</script>")[0], context);
  const render = data => vm.runInContext("render(" + JSON.stringify(data) + ")", context);
  const reply = (msg, data) => handlers.message({ source: parent, origin: "https://host.example",
    data: { jsonrpc: "2.0", id: msg.id, result: { structuredContent: data } } });
  return { nodes, messages, render, reply, poll: () => vm.runInContext("refresh()", context) };
}

test("Start Notes uses the connected call and avoids double starts", async () => {
  const { nodes, render, reply, messages } = card();
  const ready = { call_id: "bridge", status: "connected", notetaker: true, can_start: true, transcript: [] };
  render(ready);
  assert.equal(nodes.start.hidden, false);
  assert.equal(nodes.discard.hidden, true);
  const click = nodes.start.click();
  const msg = messages.at(-1);
  assert.equal(msg.params.name, "start_notes");
  assert.equal(msg.params.arguments.call_id, "bridge");
  assert.equal(msg.params.arguments.all_parties_consented, true);
  await nodes.start.click();
  assert.equal(messages.at(-1), msg);
  reply(msg, { ...ready, can_start: false, transcription: "active" });
  await click;
  assert.equal(nodes.start.hidden, true);
  assert.equal(nodes.discard.hidden, false);
});

test("Stop & Discard targets only this note, clears accessible speech and ignores a stale poll", async () => {
  const { nodes, render, messages, reply, poll } = card();
  const active = { call_id: "CA1", notetaker: true, status: "connected", transcription: "active",
    transcript: [{ speaker: "Phil", text: "Purple bicycle" }] };
  render({ ...active, notetaker: false });
  assert.equal(nodes.discard.hidden, true);
  render(active);
  assert.equal(nodes.discard.hidden, false);
  const pending = poll(), old = messages.at(-1);
  const click = nodes.discard.click();
  const stop = messages.at(-1);
  assert.equal(stop.params.name, "stop_and_discard");
  assert.equal(stop.params.arguments.call_id, "CA1");
  assert.equal(nodes.lines.children.length, 0);
  const stopped = { ...active, discarded: true, transcription: "stopped", transcript: [] };
  reply(stop, stopped);
  await click;
  reply(old, active);
  await pending;
  render(active);
  assert.equal(nodes.lines.children.length, 0);
  assert.equal(nodes.announcements.children.length, 0);
  assert.match(nodes.status.textContent, /discarded/i);
  assert.equal(nodes.discard.hidden, true);
  render({ ...active, call_id: "CA2" });
  assert.equal(nodes.lines.children.length, 1);
  assert.equal(nodes.discard.hidden, false);
});

test("failed remote stop leaves an actionable retry and never shows the discarded text", async () => {
  const { nodes, render } = card();
  render({ call_id: "CA2", notetaker: true, status: "connected", transcription: "stop_failed",
    discarded: true, transcript: [{ speaker: "Phil", text: "old" }] });
  assert.equal(nodes.lines.children.length, 0);
  assert.equal(nodes.discard.hidden, false);
  assert.match(nodes.discard.textContent, /retry/i);
});
