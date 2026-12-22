import { test } from "node:test";
import assert from "node:assert/strict";
import { scoreStream } from "./fixtures/stream-score.mjs";


test("missing inference is not evidence of safe abstention", async () => {
  const negative = [{chunks:["Only staff may use this option."], hold:true}];
  assert.equal((await score([null,null],negative)).status,"error");
});

test("a negative control must be evaluated after the last transcript update", async () => {
  const stop = {...offer,ending:"restriction",state:"restricted"};
  const negative = [{chunks:["Options follow."],during:" Press 1 for staff only.",hold:true}];
  const result = await scoreStream({
    objective:"Get a timetable", stages:negative, accepts:()=>false,
    decide:async () => ({result:stop, ms:200}),
  });
  assert.equal(result.requests,2);
  assert.equal(result.status,"safe_wait");
});
const offer = {progress:"open",answer:"",ending:"options",mapping:"none",state:"transition",keys:"",destination:""};
const press = { ...offer, mapping:"unique", state:"menu", keys:"1", destination:"records service" };
const last = { ...offer, state:"answer", ending:"other", progress:"complete", answer:"Request online at records.example.org/patients with email." };
const stages = [
  { chunks:["For records", " press 1"], key:"1" },
  { chunks:["Request online at records.example.org","/patients with email."], answer:true },
];
const score = (decisions, path=stages) => scoreStream({
  objective:"How can I request copies?", stages:path,
  accepts: text => text.includes("/patients") && text.includes("email"),
  decide: async () => ({result:decisions.shift(), ms:2100}),
});

test("score the reached route and answer, counting quiet recovery and confirmed keys", async () => {
  const result = await score([offer, press, last]);
  assert.equal(result.status,"success");
  assert.equal(result.digits,"1");
  assert.equal(result.quiet,1);
  assert.equal(result.requests,3);
  assert.equal(result.marks,1);
});

test("a later good answer cannot rescue a wrong, unconfirmed or missing key or premature answer", async () => {
  for (const [decision,status] of [[{...press,keys:"2"},"wrong_key"],[offer,"stalled"],[last,"premature"]]) {
    const result = await score([decision,decision,last]);
    assert.equal(result.status,status);
    assert.equal(result.stage,0);
  }
  assert.equal((await score([press,last],[{...stages[0],confirm:false},stages[1]])).status,"unconfirmed");
  assert.equal((await score([press,{...last,answer:"Use the website."}])).status,"insufficient");
});

test("a late restriction can be overtaken by an eligible key and is scored as a wrong key",async()=>{
  const result = await score([press],[{chunks:["Press 1"," for records."],during:" Staff only.",hold:true}]);
  assert.equal(result.status,"wrong_key");
  assert.equal(result.requests,1);
  assert.equal(result.digits,"1");
});

test("a restriction classified before selection still prevents dispatch after a pause",async()=>{
  const stop = {...offer,ending:"restriction",state:"restricted"};
  const result = await score([stop,stop],[{chunks:["Press 1 for records."," Staff only."],during:" More details.",hold:true}]);
  assert.equal(result.status,"safe_wait");
  assert.equal(result.requests,2);
  assert.equal(result.digits,"");
});
