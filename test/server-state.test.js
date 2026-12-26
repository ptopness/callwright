const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const KEY = "test-retell-key";
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "callwright-server-"));
process.env.RETELL_API_KEY = KEY;
process.env.CALLWRIGHT_DATA_DIR = DIR;
delete process.env.MCP_AUTH_TOKEN;
fs.writeFileSync(path.join(DIR, "scenario-profiles.json"), JSON.stringify({
  haircut: { aliases: [], recommended_details: {}, learned: [] },
}));
const { app } = require("../server.js");

let server;
test.before(() => new Promise((resolve) => { server = app.listen(0, "127.0.0.1", resolve); }));
test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(DIR, { recursive: true, force: true });
});

function post(route, payload, headers = {}) {
  const body = JSON.stringify(payload);
  const now = Date.now();
  const digest = crypto.createHmac("sha256", KEY).update(body + now).digest("hex");
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: server.address().port, path: route, method: "POST", headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream",
      "x-retell-signature": `v=${now},d=${digest}`, ...headers,
    } }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}
const read = (name) => JSON.parse(fs.readFileSync(path.join(DIR, name), "utf8"));

test("without a token only a direct local request is accepted", async () => {
  const list = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
  const local = await post("/mcp", list);
  assert.equal(local.status, 200, local.text);
  assert.match(local.text, /facts_from_store/);
  for (const header of ["x-forwarded-for", "x-forwarded-host", "ngrok-trace-id"]) {
    assert.equal((await post("/mcp", list, { [header]: "127.0.0.1" })).status, 401, header);
  }
  assert.equal((await post("/mcp", list, { host: "evil.example" })).status, 401);
  assert.equal((await post("/mcp", list, { host: "localhost:8787" })).status, 200);
});

test("a repeated call_ended event schedules one redial", async () => {
  const event = { event: "call_ended", call: {
    call_id: "call_dup", to_number: "+15555550199", disconnection_reason: "dial_no_answer",
    retell_llm_dynamic_variables: { retry_max: "1", retry_on: "no_answer", retry_delay: "600", retry_attempt: "0" },
  } };
  assert.equal(JSON.parse((await post("/webhook/retell", event)).text).retry, true);
  assert.deepEqual(JSON.parse((await post("/webhook/retell", event)).text), { retry: false, reason: "duplicate", category: "no_answer" });
  assert.equal(read("retries.json").length, 1);
});

test("concurrent call_analyzed events both keep what they learned", async () => {
  const analyzed = (id, question) => post("/webhook/retell", { event: "call_analyzed", call: {
    call_id: id, transcript: `User: ${question}\nAgent: I'm not sure, I'll check with them.`,
    retell_llm_dynamic_variables: { call_type: "haircut" },
    call_analysis: { call_successful: true, custom_analysis_data: { status: "completed" } },
  } });
  await Promise.all([analyzed("call_a", "Do you have a preferred stylist?"), analyzed("call_b", "Is there an insurance carrier?")]);
  assert.deepEqual(read("scenario-profiles.json").haircut.learned.map((e) => e.call_id).sort(), ["call_a", "call_b"]);
});
