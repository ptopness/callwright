const test = require("node:test");
const assert = require("node:assert");
const Module = require("node:module");

// The serverless webhook has its own package.json; stub what it loads.
let sendResult;
const load = Module._load;
Module._load = function (name, ...rest) {
  if (name === "resend") return { Resend: class { constructor() { this.emails = { send: async () => sendResult }; } } };
  if (name === "retell-sdk") return { Retell: { verify: () => true } };
  return load.call(this, name, ...rest);
};
const handler = require("../webhook/api/retell-webhook.js");
test.after(() => { Module._load = load; });

const call = {
  call_id: "call_1",
  retell_llm_dynamic_variables: { business_name: "<b>Shop</b>", objective: "Ask\nprice <i>" },
  call_analysis: { call_summary: "<img src=x>", custom_analysis_data: { status: "completed", unmet_items: "<script>" } },
};

test("result email escapes everything that came from the call", () => {
  const { subject, html } = handler.buildEmail(call);
  for (const raw of ["<b>Shop", "<i>", "<img", "<script>"]) assert.ok(!html.includes(raw), raw);
  assert.ok(html.includes("history=call_1"));
  assert.ok(!subject.includes("\n"));
});

test("a rejected email is not reported as sent", async (t) => {
  t.mock.method(console, "error", () => {});
  const post = async () => {
    let status, body;
    const res = { status(s) { status = s; return this; }, json(b) { body = b; return this; }, end() { return this; } };
    await handler({ method: "POST", headers: {}, body: { event: "call_analyzed", call } }, res);
    return { status, body };
  };
  sendResult = { data: null, error: { message: "domain not verified" } };
  const failed = await post();
  assert.equal(failed.status, 200);
  assert.equal(failed.body.emailed, false);
  sendResult = { data: { id: "e1" }, error: null };
  assert.equal((await post()).body.emailed, true);
});
