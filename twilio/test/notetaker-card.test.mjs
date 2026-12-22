import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const html = readFileSync(new URL("../src/live-transcript.html", import.meta.url), "utf8");

function card(clipboard) {
  const nodes = {}, handlers = {}, messages = [];
  function element() {
    return {
      textContent: "", hidden: true, children: [],
      focus() {}, select() { this.selected = true; },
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
  const context = vm.createContext({ window, document, navigator: { clipboard }, setTimeout: () => 1, clearTimeout() {},
    ResizeObserver: class { observe() {} disconnect() {} } });
  vm.runInContext(html.split("<script>")[1].split("</script>")[0], context);
  const render = data => vm.runInContext("render(" + JSON.stringify(data) + ")", context);
  const reply = (msg, data) => handlers.message({ source: parent, origin: "https://host.example",
    data: { jsonrpc: "2.0", id: msg.id, result: { structuredContent: data } } });
  return { nodes, messages, render, reply, poll: () => vm.runInContext("refresh()", context) };
}

test("Copy Transcript writes the entire current conversation locally and preserves speaker labels", async () => {
  const writes = [];
  const { nodes, render, messages } = card({ writeText: text => writes.push(text) });
  const call = { call_id: "a", status: "connected", transcript: [] };
  render(call);
  assert.equal(nodes.copy.hidden, true);
  const turns = Array.from({ length: 60 }, (_, i) => ({ speaker: "Office", text: "Line " + i }));
  render({ ...call, transcript: turns });
  assert.equal(nodes.copy.hidden, false);
  await nodes.copy.click();
  assert.equal(writes[0], turns.map(t => "Office: " + t.text).join("\n"));
  assert.match(nodes.copyStatus.textContent, /copied/i);
  render({ ...call, notetaker: true, attached: true, before_handoff: turns, status: "ended",
    transcript: [{speaker: "Phil", text: "Gracias."}, {speaker: "Office", text: "De nada."}] });
  await nodes.copy.click();
  assert.equal(writes[1], "Phil: Gracias.\nOffice: De nada.");
  assert.equal(messages.length, 1);
});

test("The saved transcript includes the last partial turn and both parts of a split web address", async () => {
  const writes = [];
  const { nodes, render } = card({ writeText: text => writes.push(text) });
  const call = { call_id: "partial", notetaker: true, status: "connected",
    transcript: [{ speaker: "Office", text: "Go to example.org" }] };
  render(call);
  const copying = nodes.copy.click();
  render({ ...call, status: "ended", transcript: [...call.transcript, { speaker: "Office", text: "/forms" }] });
  await copying;
  assert.match(nodes.copyStatus.textContent, /so far/i);
  await nodes.copy.click();
  assert.deepEqual(writes, ["Office: Go to example.org", "Office: Go to example.org\nOffice: /forms"]);
});

test("Denied clipboard allows manual copy and discard clears the fallback", async () => {
  for (const clipboard of [undefined, { writeText: async () => { throw Error("denied"); } }]) {
    const {nodes, render} = card(clipboard);
    const call = { call_id: "a", status: "connected", notetaker: true, transcription: "active",
      transcript: [{speaker: "Office", text: "example.org"}] };
    render(call);
    await nodes.copy.click();
    assert.equal(nodes.manual.value, "Office: example.org");
    assert.equal(nodes.manual.selected, true);
    assert.equal(nodes.manual.hidden, false);
    nodes.discard.click();
    render(call);
    assert.equal(nodes.manual.value, "");
    assert.equal(nodes.manual.hidden, true);
    assert.equal(nodes.copy.hidden, true);
  }
});

test("Switching to private notes on the same call clears manual copy and ignores pending writes", async () => {
  const prior = {call_id: "a", status: "connected", transcript: [{speaker: "Agent", text: "earlier"}]};
  const notes = {...prior, notetaker: true, attached: true, before_handoff: prior.transcript,
    transcript: [{speaker: "Owner", text: "later"}]};
  for (const delayed of [false, true]) {
    let fail;
    const {nodes, render} = card({ writeText: () => new Promise((_, reject) => { fail = reject; }) });
    render(prior);
    const pending = nodes.copy.click();
    if (delayed) render(notes);
    fail(Error("denied"));
    await pending;
    if (!delayed) render(notes);
    assert.equal(nodes.manual.hidden, true);
    assert.equal(nodes.manual.value, "");
    assert.equal(nodes.copyStatus.textContent, "");
    assert.equal(nodes.copy.disabled, false);
    assert.equal(nodes.copy.hidden, false);
  }
});

test("A delayed clipboard failure cannot show another call’s text", async () => {
  let fail;
  const {nodes, render} = card({ writeText: () => new Promise((_, reject) => { fail = reject; }) });
  render({call_id: "a", status: "ended", transcript: [{speaker: "A", text: "private"}]});
  const pending = nodes.copy.click();
  render({call_id: "b", status: "connected", transcript: []});
  fail(Error("denied"));
  await pending;
  assert.equal(nodes.manual.hidden, true);
  assert.equal(nodes.copyStatus.textContent, "");
});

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
