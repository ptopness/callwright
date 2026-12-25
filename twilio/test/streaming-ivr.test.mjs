import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {fixedRecording} from "../eval/ivr-v2/fixed.mjs";
import {run} from "../eval/ivr-v2/blind.mjs";

const fixture=async name=>JSON.parse(await readFile(
  new URL("../eval/ivr-v2/fixtures/streaming"+name+".json",import.meta.url)));
const recordings=await fixture("");
const tapes=await fixture("-responses");
const {streaming}=JSON.parse(await readFile(
  new URL("../eval/ivr-v2/fixtures/confirmation-responses.json",import.meta.url)));

async function replay(index){
  const rec=recordings[index],input=fixedRecording(rec);
  // Reuse the original live prefix only up to the old hangup. Every
  // request from that point uses a new measured response for its phase.
  const tape=tapes[index].slice(0,-1);
  for(const response of streaming[index]){
    const {next}=await run(input,"integrated",tape);
    const request=JSON.parse(next.input[1].content);
    assert.equal(request.phase,response.phase);
    // Saved final replies answer the older whole-answer question. They have no
    // change field, so the confirmed answer is kept as not fully verified.
    if(request.accepted_answer)assert.equal(next.text.format.schema.properties.action,undefined);
    else if(request.phase!=="live")assert.deepEqual(next.text.format.schema.properties.action.enum,["wait"]);
    tape.push(response);
  }
  assert.equal(input.stages[0].speech.map(([,s])=>s).join(""),rec.text);
  const r=await run(input,"integrated",tape);
  assert.equal(r.next,undefined,rec.name);
  assert.equal(r.reads,tape.length);
  assert.deepEqual(r.monitors,[]);
  assert.equal(r.played,r.sent);
  assert.equal(r.final,true);
  return r;
}

test("live Tucson excerpt: the isolated greeting must not trigger a person stop or fabricate a forecast",async()=>{
  assert.equal(tapes[0][0].d.scene,"person");
  assert.equal(tapes[0][1].d.scene,"recording");
  const r=await replay(0);
  assert.equal(r.stop,"cutoff");
  assert.equal(r.sent,"");
  assert.equal(r.answer,undefined);
});

test("Longmont: wait for the full card requirement without taking the account option",async()=>{
  const r=await replay(1);
  assert.equal(r.sent,"1");
  assert.equal(r.stop,"hangup.menu_navigation_complete");
  assert.deepEqual(streaming[1].map(r=>r.phase),["confirm","live","live","confirm","final"]);
  assert.equal(streaming[1][0].d.progress,"partial");
  assert.equal(r.ms,51500);
  for (const fact of ["409","Monday","Sunday","photo","address","17","guardian"]) assert.ok(r.answer.includes(fact));
});

test("clinic: distinguish confirmed tones from obtaining the procedure",async()=>{
  const r=await replay(2);
  assert.equal(r.sent,"591");
  assert.equal(r.answer,undefined);
  assert.equal(r.stop,"cutoff");
});

test("historical Tucson continuation: finish a useful forecast during ongoing updates",async()=>{
  const r=await replay(3);
  assert.equal(r.sent,"21");
  assert.deepEqual(streaming[3].map(r=>r.phase),["confirm","final"]);
  assert.equal(streaming[3][0].d.progress,"complete");
  assert.equal(r.stop,"hangup.menu_navigation_complete");
  assert.ok(r.ms<62000);
  for (const fact of ["Tucson","24","30","Wednesday","43","49"]) assert.ok(r.answer.includes(fact));
});
