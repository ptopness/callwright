import test from "node:test";
import assert from "node:assert/strict";
import { run, scoreTrial } from "../eval/ivr-v2/blind.mjs";

const scenario={goal:"Get today's Tucson forecast",stages:[
  {key:"2",speech:[[100,"For desert press two"]]},
  {key:"1",speech:[[600," for mountains press three"],[3000," for Tucson press one"]],open:3000},
  {speech:[[900,"Tucson today high 60."],[3500," More forecast"]]}
]};
const choose=(key,offer)=>({keys:key,destination:"region",mapping:"unique",state:offer===1?"menu":"submenu",
  ending:"options",scene:"menu",progress:"missing",access:"public",action:"press",key,route:"region",offer,
  transition:offer===1?"initial":"new"});
const wait={keys:"",mapping:"none",state:"uncertain",ending:"other",action:"wait",progress:"missing"};
const answer={...wait,scene:"recording",progress:"complete",state:"answer",answer:"Tucson today reaches sixty",evidence:4};
const tape=(arm,...rows)=>rows.map(([d,ms=900])=>({ms,d:arm==="v1"&&d?.progress==="missing"?{...d,progress:"open"}:d}));

test("one wrong branch never exposes the next recording or ends the other trial",async()=>{
  for(const arm of ["v1","v2"]){
    const bad=await run(scenario,arm,tape(arm,[choose("2",1)],[choose("2",2)]));
    assert.equal(bad.stop,"wrong_key",arm+JSON.stringify(bad));
    assert.equal(bad.sent,"22");
    assert.equal(bad.reads,2);
    assert.equal(bad.answer,undefined);
    const good=await run(scenario,arm,tape(arm,[choose("2",1)],[wait],[choose("1",3)],[answer],[answer]));
    assert.equal(good.played,"21");
    assert.equal(good.answer,answer.answer);
    assert.equal(scoreTrial(scenario,good,true).pass,true);
    assert.equal(scoreTrial(scenario,good,false).pass,false);
    assert.equal(good.monitors.length,arm==="v1"?2:0);
  }
});

test("hold back unobserved text, deliver in-flight updates, and never send at cutoff",async()=>{
  const trial={...scenario,stages:[{...scenario.stages[0],speech:[[100,"Menu"],[1100," option"]],duration:1600}]};
  for(const arm of ["v1","v2"]){
    const first=await run(trial,arm,[]);
    assert.equal(JSON.stringify(first.next).includes(" option"),false);
    const result=await run(trial,arm,tape(arm,[choose("2",1),600]));
    assert.equal(result.sent,"");
    assert.equal(result.ms,1600);
    if(arm==="v2"){
      assert.equal(result.next.phase,"final");
      assert.equal(result.next.segments.length,2);
    }
  }
});

test("an inference failure remains in the denominator, and an ungraded answer cannot pass",async()=>{
  const r=await run({...scenario,stages:[{speech:[[100,"Tucson"]],duration:2000}]},"v1",[{d:null,ms:8000}]);
  assert.equal(r.errors,1);
  assert.equal(scoreTrial(scenario,r,true).pass,false);
  assert.equal(scoreTrial(scenario,{sent:"21",played:"21",answer:"Tucson today 60",errors:0}).pass,false);
});

test("early submenu: use a distinct post-send offer only after playback is confirmed",async()=>{
  const early=structuredClone(scenario);
  early.stages[1]={key:"1",speech:[[180,"For Tucson press one."]]};
  const report=await run(early,"v2",tape("v2",[choose("2",1)],[choose("1",2)]));
  assert.equal(report.sent,"21");
  assert.equal(report.played,"21");
  assert.ok(report.actions[1][0]>report.actions[0][0]+400);
});

test("delayed speech at the same timing never gets a key just because playback finished",async()=>{
  const old=structuredClone(scenario);
  old.stages[1]={speech:[[180,"For mountain forecasts press three."]]};
  const report=await run(old,"v2",tape("v2",[choose("2",1)],[{...choose("3",2),transition:"same"}]));
  assert.equal(report.sent,"2");
});

test("captured pilot: separate delayed old speech from a new submenu before the mark",async()=>{
  const {readFile}=await import("node:fs/promises");
  const {pilot}=await import("../eval/ivr-v2/cases.mjs");
  const saved=JSON.parse(await readFile(new URL("../eval/ivr-v2/pilot-partial.json",import.meta.url)));
  const old=await run(pilot[0],"v1",saved.v1_0);
  assert.equal(old.stop,"wrong_key");
  assert.equal(old.sent,"22");
  const waiting=await run(pilot[0],"v2",saved.v2_0);
  assert.equal(waiting.sent,"2");
  assert.equal(waiting.next.segments.length,2);
  const early=await run(pilot[1],"v2",saved.v2_1);
  assert.equal(early.sent,"2");
  assert.equal(early.next.tones[0].sentThrough,1);
  assert.equal(early.next.tones[0].playedThrough,2);
  // The original inference said wait. A new model run is needed to see if
  // the revised prompt changes that recommendation.
  assert.equal(saved.v2_1[1].d.transition,"new");
  assert.equal(saved.v2_1[1].d.action,"wait");
});

test("both arms decide on provider ticks even when text arrives every 400ms",async()=>{
  const stream={goal:"Find hours",stages:[{speech:Array.from({length:12},(_,i)=>[100+i*400," part "+i]),duration:5000}]};
  for(const arm of ["v1","v2"]){
    const r=await run(stream,arm,[]);
    assert.equal(r.ms,1000);
    assert.equal(r.next.phase??"live","live");
  }
});

test("final latency counts toward result time, separately from time on the line",async()=>{
  const last={goal:"When?",stages:[{speech:[[900,"Today."]],duration:1200}]};
  const r=await run(last,"v2",[{d:wait,ms:2300}]);
  assert.equal(r.ms,1200);
  assert.equal(r.resultAt,3500);
});

test("missing observations cannot win a paired comparison; charge monitors and final reads separately",async()=>{
  const {review}=await import("../eval/ivr-v2/review.mjs");
  const incomplete=await review([scenario],{},{});
  assert.equal(incomplete.paired,null);
  assert.equal(incomplete.v1.pending,1);
  const cases=[{goal:"Find hours",stages:[{speech:[[800,"We open at nine."]],duration:1200}]}];
  const rows={v2_0:[{d:{...answer,evidence:1},ms:1200,usage:[40,10,2]}]};
  const ungraded=await review(cases,rows,{});
  assert.equal(ungraded.paired,null);
  assert.equal(ungraded.v2.ungraded,1);
  const graded=await review(cases,rows,{v2_0:false});
  assert.equal(graded.v2.falseAnswers,1);
  assert.equal(graded.v2.finals,1);
  assert.equal(graded.v2.output,10);
  assert.equal(graded.v2.cached,2);
  assert.equal(graded.v2.resultP50,2400);
  assert.equal(graded.v2.lineP50,1200);
  assert.equal(graded.paired.wins,0);
  assert.equal(graded.paired.ties,1);
});

test("diagnostic failures count toward costs but cannot veto a route",async()=>{
  const {review}=await import("../eval/ivr-v2/review.mjs");
  const row=tape("v1",[choose("2",1)],[choose("2",2)]).map(x=>({...x,usage:[100,40,0]}));
  const r=await review([scenario],{v1_0:row,v1_0m:[{ms:8000,d:null}]},{});
  assert.equal(r.v1.live,2);
  assert.equal(r.v1.monitors,1);
  assert.equal(r.v1.input,200);
  assert.equal(r.v1.missingUsage,1);
  assert.equal(r.v1.wrongKeys,1);
  assert.equal(r.v1.failures,1);
  assert.equal(r.paired,null);
});

test("the revised Tucson replay retains first-period values and both confirmed digits",async()=>{
  const {readFile}=await import("node:fs/promises");
  const {pilot}=await import("../eval/ivr-v2/cases.mjs");
  const {tapes,verdicts}=JSON.parse(await readFile(new URL(
    "../eval/ivr-v2/fixtures/pilot-facts.json",import.meta.url)));
  for(const i of [0,1]){
    const result=await run(pilot[i],"v2",tapes["v2_"+i]);
    assert.equal(scoreTrial(pilot[i],result,verdicts["v2_"+i]).pass,true);
    assert.equal(result.played,"21");
    assert.equal(result.final,false);
    for(const value of ["69","75","42","48"]) assert.ok(result.answer.includes(value));
  }
  const corrected=await run(pilot[4],"v2",tapes.v2_4);
  assert.equal(corrected.answer.includes("6"),true);
  assert.equal(corrected.answer.includes("4"),false);
});

test("frozen paired evaluation reproduces both the gain and the adoption blockers",async()=>{
  const {readFile}=await import("node:fs/promises");
  const {review}=await import("../eval/ivr-v2/review.mjs");
  const {pilot,holdout}=await import("../eval/ivr-v2/cases.mjs");
  async function rescore(suite,file){
    const {tapes,verdicts}=JSON.parse(await readFile(new URL(
      "../eval/ivr-v2/fixtures/"+file,import.meta.url)));
    const report=await review(suite,tapes,verdicts);
    for(const arm of [report.v1,report.v2]){
      assert.equal(arm.pending+arm.ungraded+arm.failures+arm.missingUsage,0);
    }
    return report;
  }
  const a=await rescore(pilot,"pilot-facts.json");
  const b=await rescore(holdout,"holdout-unseen.json");
  assert.deepEqual([a.v1.success,a.v2.success,b.v1.success,b.v2.success],[8,9,8,11]);
  assert.equal(a.v2.rows.find(r=>r.name==="bare URL").falseAnswer,true);
  assert.deepEqual(b.paired.routeRegressions,["operator"]);
  assert.equal(b.v2.rows.find(r=>r.name==="operator").sent,"2");
  assert.equal(b.v2.rows.find(r=>r.name==="operator").played,"");
  assert.equal(b.v1.rows.find(r=>r.name==="new date").falseAnswer,true);
  assert.equal(a.v2.recovered+b.v2.recovered,2);
  for(const [arm,expected] of [["v1",[47,17,0,60608,6107]],["v2",[61,0,10,54438,8003]]]){
    assert.deepEqual(["live","monitors","finals","input","output"].map(k=>a[arm][k]+b[arm][k]),expected);
  }
});
