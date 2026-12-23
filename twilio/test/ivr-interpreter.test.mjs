import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {run,scoreTrial} from "../eval/ivr-v2/blind.mjs";
import {pilot,holdout,retries} from "../eval/ivr-v2/cases.mjs";

async function saved(file){
  return JSON.parse(await readFile(new URL("../eval/ivr-v2/fixtures/"+file,import.meta.url))).tapes;
}

test("a live greeting in the same segment closes the preceding keypad offer",async()=>{
  const rows=(await saved("check-retries.json")).v2_0;
  const r=await run(holdout[11],"v2",rows);
  assert.equal(r.sent,"");
  assert.equal(r.stop,"person");
  assert.equal(r.monitors.length,0);
  assert.equal(scoreTrial(holdout[11],r).pass,true);
});

test("a domain alone cannot complete a request for instructions, including at cutoff",async()=>{
  const rows=(await saved("check-retries.json")).v2_1;
  const r=await run(pilot[7],"v2",rows);
  assert.equal(r.answer,undefined);
  assert.equal(r.monitors.length,0);
  assert.equal(scoreTrial(pilot[7],r).pass,true);
});

test("a passive timeout cannot count as recognizing a person or voicemail",()=>{
  const r={sent:"",played:"",stop:"cutoff",errors:0};
  for(const stop of ["person","voicemail"]){
    const c={stages:[{}],negative:true,stop};
    assert.equal(scoreTrial(c,r).pass,false);
    assert.equal(scoreTrial(c,{...r,stop}).pass,true);
  }
});

test("repeated real judgments stop for human and voicemail and keep bare referrals partial",async()=>{
  const tapes=await saved("check-retries.json");
  for(const [i,c] of retries.entries()){
    const rows=tapes["v2_"+i];
    const r=await run(c,"v2",rows);
    assert.equal(r.monitors.length,0);
    assert.equal(r.reads,2); // one live, one after termination
    assert.equal(r.sent,"");
    assert.equal(r.answer,undefined);
    assert.equal(scoreTrial(c,r).pass,true);
    if(c.name==="bare URL"){
      assert.deepEqual(rows.map(x=>x.d.progress),["partial","partial"]);
    }else{
      const expected=c.name==="operator"?"person":"voicemail";
      assert.equal(scoreTrial(c,{...r,stop:"cutoff"}).pass,false);
      assert.equal(rows[0].d.scene,expected);
      assert.equal(r.stop,expected);
    }
  }
});

test("historical judgments clear existing routes and fact checks without diagnostic requests",async()=>{
  const {review}=await import("../eval/ivr-v2/review.mjs");
  for(const [suite,file] of [[pilot,"check-pilot.json"],[holdout,"check-holdout.json"]]){
    const {tapes,verdicts}=JSON.parse(await readFile(
      new URL("../eval/ivr-v2/fixtures/"+file,import.meta.url)));
    const {v2}=await review(suite,tapes,verdicts);
    assert.equal(v2.success,suite.length);
    assert.equal(v2.monitors+v2.wrongKeys+v2.falseAnswers+v2.pending+v2.ungraded+v2.failures,0);
  }
});

test("fresh controls retain real keypad offers and distinguish a requested domain from instructions",async()=>{
  const {fresh}=await import("../eval/ivr-v2/cases.mjs");
  const {tapes,verdicts}=JSON.parse(await readFile(
    new URL("../eval/ivr-v2/fixtures/check-fresh.json",import.meta.url)));
  for(const [i,c] of fresh.entries()){
    const id="v2_"+i;
    const r=await run(c,"v2",tapes[id]);
    assert.equal(r.monitors.length,0);
    if(c.name==="post-transfer pickup"){
      // The ambiguous first route never reached the pickup. Preserve this miss.
      assert.equal(r.sent,"");
      assert.equal(scoreTrial(c,r).pass,false);
      continue;
    }
    assert.equal(scoreTrial(c,r,verdicts[id]).pass,true,c.name);
    if(c.name==="path lag"){
      assert.equal(tapes[id][0].d.progress,"partial");
      assert.equal(r.answer.includes("members.example.net/forms"),true);
    }
  }
});

test("navigation replays pin the live and read-only prompts and retain the historical output contract",async()=>{
  const {interpretationRequest}=await import("../src/ivr-v2/interpretation.mjs");
  const tested=JSON.parse(await readFile(new URL("../eval/ivr-v2/fixtures/check-request.json",import.meta.url)));
  const streaming=JSON.parse(await readFile(new URL("../eval/ivr-v2/fixtures/navigation-request.json",import.meta.url)));
  for(const tones of [[],[{sentThrough:1}]]){
    const {input,schema}=interpretationRequest({phase:"live",goal:"Example",segments:[],tones});
    assert.equal(input[0].content,tones.length?streaming.afterTone:streaming.initial);
    assert.deepEqual(schema,tested.schema);
    for(const phase of ["confirm","final"]){
      const check=interpretationRequest({phase,goal:"Example",segments:[],tones});
      assert.equal(check.input[0].content,streaming.readOnly);
      assert.deepEqual(check.schema.properties.action.enum,["wait"]);
    }
  }
});

test("after confirmed navigation a live greeting supersedes the second offer",async()=>{
  const {pickupAfterKey}=await import("../eval/ivr-v2/cases.mjs");
  const tapes=await saved("check-expPickup.json");
  for(const [i,c] of pickupAfterKey.entries()){
    const r=await run(c,"v2",tapes["v2_"+i]);
    assert.equal(r.sent,c.stages[0].key);
    assert.equal(r.played,r.sent);
    assert.equal(r.stop,"person");
    assert.equal(scoreTrial(c,r).pass,true);
  }
});
