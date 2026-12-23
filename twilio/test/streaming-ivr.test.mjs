import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {fixedRecording} from "../eval/ivr-v2/fixed.mjs";
import {run} from "../eval/ivr-v2/blind.mjs";

const fixture=async name=>JSON.parse(await readFile(
  new URL("../eval/ivr-v2/fixtures/streaming"+name+".json",import.meta.url)));
const recordings=await fixture("");
const tapes=await fixture("-responses");

async function replay(index){
  const rec=recordings[index],input=fixedRecording(rec),tape=tapes[index];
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

test("Longmont: do not take the account option, stop before the second pass through the recording",async()=>{
  const r=await replay(1);
  assert.equal(r.sent,"1");
  assert.equal(r.stop,"hangup.menu_navigation_complete");
  assert.ok(r.ms<51000);
  for (const fact of ["409","Monday","Sunday","photo","address"]) assert.ok(r.answer.includes(fact));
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
  assert.equal(r.stop,"hangup.menu_navigation_complete");
  assert.ok(r.ms<62000);
  for (const fact of ["Tucson","24","30","Wednesday","43","49"]) assert.ok(r.answer.includes(fact));
});
