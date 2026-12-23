import test from "node:test";
import assert from "node:assert/strict";
import { navigation } from "../src/ivr-v2/controller.mjs";
import { objective, forecast, returningMenu } from "./fixtures/tucson.mjs";
import { generalGoal, libraryAnswer } from "./fixtures/longmont.mjs";

const wait = { scene:"menu", transition:"unclear", action:"wait", key:"", route:"", offer:0,
  access:"none", progress:"missing", answer:"", evidence:0 };
const choice = (key,route,offer,transition="new") => ({
  ...wait, action:"press", access:"public", key, route, offer, transition
});
function read(h, result, now=0) {
  const q=h.request(now);
  assert.ok(q);
  return h.resolve(q.id,result,now+1);
}

test("Tucson: keep speech received during inference and playback, reject a second 2 from the old menu",()=>{
  const h=navigation(objective);
  h.hear("For lower elevation and desert forecasts, press 2",17000);
  const q=h.request(17621);
  h.hear(" For higher elevation and mountain",18900);
  assert.equal(h.resolve(q.id,choice("2","desert forecasts",1,"initial"),19931)?.key,"2");
  h.hear(" forecasts, press 3",20110);
  assert.equal(h.request(20200),null);
  h.mark(1,20331);
  const next=h.request(21120);
  assert.equal(q.segments.length,1);
  assert.deepEqual(next.tones[0],{id:1,key:"2",route:"desert forecasts",
    selectedThrough:1,sentThrough:2,playedThrough:3,sentAt:19931,playedAt:20331});
  assert.equal(next.segments.map(s=>s.text).join(""),"For lower elevation and desert forecasts, press 2 For higher elevation and mountain forecasts, press 3");
  assert.equal(h.resolve(next.id,choice("2","desert forecasts",1),23623),null);
  h.hear(" For the Tucson metro area, press 1",24000);
  assert.equal(read(h,choice("1","Tucson metro",4),24500).key,"1");
});

test("Longmont: an option spanning dispatch belongs to the prior menu even if the digit arrives later",()=>{
  const h=navigation(generalGoal);
  h.hear("Para información sobre la ubicación y el horario de la biblioteca, presione uno.",6400);
  const first=h.request(6500);
  h.hear(" Para información de su cuenta",8610);
  const one=h.resolve(first.id,choice("1","location",1,"initial"),8716);
  h.hear(" e",9000);
  h.mark(one.id,9113);
  h.hear(" información general, presione cinco.",11200);
  // The start of the entire offer, rather than the word for five, is its evidence.
  assert.equal(read(h,choice("5","information",2),12500),null);
  assert.equal(h.decisionResult,"no_new_offer");
  assert.deepEqual(h.decisionFailures,["offer_before_send"]);
  assert.equal(h.outcome().played,"1");
});

test("an ignored key or unchanged announcement cannot unlock another press",()=>{
  const h=navigation("Get the library hours");
  h.hear("For hours press 1",1);
  const q=h.request(2);
  const d=choice("1","hours",1,"initial");
  assert.equal(h.resolve(q.id,d,3).key,"1");
  assert.equal(h.resolve(q.id,d,4),null);
  h.hear(" For hours press 1",5);
  assert.equal(h.mark(2,6),false);
  assert.equal(h.request(7),null);
  assert.equal(h.mark(1,8),true);
  assert.equal(h.mark(1,9),false);
  assert.equal(read(h,choice("1","hours",2,"same"),10),null);
  h.hear(" One for hours",12);
  assert.equal(read(h,choice("1","hours",3,"unclear"),13),null);
  assert.equal(h.outcome().tones.length,1);
});

test("records: distinct decisions can use 1 three times, even across another IVR",()=>{
  const h=navigation("How does an existing patient request prior records?");
  for(const [i,[key,route]] of [["5","returning patient"],["9","records"],["1","records partner"],
    ["1","request records"],["1","patient"]].entries()){
    h.hear(route+" press "+key,10*i);
    assert.equal(read(h,choice(key,route,i+1,i?"new":"initial"),10*i+1).key,key);
    h.mark(i+1,10*i+4);
  }
  assert.equal(h.outcome().tones.map(x=>x.key).join(""),"59111");
});

test("only public, single, grounded offers are eligible; no dispatch after closure",()=>{
  for(const bad of [{offer:0},{offer:2},{key:"0"},{key:"12"},{key:"*"},{route:""},
    {access:"restricted"},{access:"conflict"},{scene:"hold"},{scene:"voicemail"},
    {scene:"person"},{scene:"transfer"},{transition:"same"},{action:"wait"}]){
    const h=navigation(objective);
    h.hear("Offer",1);
    assert.equal(read(h,{...choice("2","forecast",1,"initial"),...bad},2),null);
    assert.equal(h.outcome().tones.length,0);
  }
  const h=navigation(objective);
  h.hear("Offer",1);
  const q=h.request(2);
  h.end("disconnect");
  assert.equal(h.resolve(q.id,choice("2","forecast",1,"initial"),4),null);
});

const complete=(answer,evidence,scene="recording")=>({...wait,scene,progress:"complete",answer,evidence});

test("a returning menu can coexist with a complete forecast, even with a proposed key",()=>{
  const h=navigation(objective);
  h.hear(forecast,0);
  read(h,complete("Sunny in Tucson",1),1);
  assert.equal(h.outcome().ended,undefined);
  assert.equal(h.request(3),null);
  h.hear(returningMenu,4);
  read(h,{...choice("1","metro",2,"initial"),progress:"complete",answer:"Sunny in Tucson",evidence:1},5);
  assert.equal(h.commitGoal(),true);
  assert.equal(h.outcome().ended,"goal");
  assert.equal(h.outcome().tones.length,0);
  assert.equal(h.outcome().answer,"Sunny in Tucson");
  assert.equal(h.finalRequest(8),null);
});

test("Longmont: a remote hangup after one assessment preserves a current answer",()=>{
  const h=navigation(generalGoal);
  h.hear(libraryAnswer,0);
  read(h,complete("409 Kimbark. Sunday 1 to 5.",1),1);
  assert.equal(h.outcome().answered,false);
  h.end("remote");
  assert.equal(h.outcome().ended,"remote");
  assert.equal(h.outcome().answered,true);
  assert.equal(h.finalRequest(3),null);
});

test("late correction overtakes the second complete assessment and invalidates the old answer",()=>{
  const h=navigation(generalGoal);
  h.hear(libraryAnswer,0);
  read(h,complete("Sunday 1 to 5",1),1);
  h.hear(" Este mensaje se repite.",3);
  const q=h.request(4);
  h.hear(" Corrección, el domingo hasta las cuatro.",5);
  h.resolve(q.id,complete("Sunday 1 to 5",1,"replay"),6);
  assert.equal(h.ended,undefined);
  assert.equal(h.outcome().answer,undefined);
  const final=h.request(7);
  assert.equal(final.phase,"confirm");
  assert.equal(final.segments.length,3);
  assert.equal(h.finalRequest(8),null);
  h.resolve(final.id,complete("Sunday 1 to 4",3),9);
  assert.equal(h.outcome().answer,"Sunday 1 to 4");
  assert.equal(h.outcome().ended,"goal");
  assert.equal(h.finalRequest(10),null);
});

test("incomplete, invalid or failed assessments break the pair and a final read can never send",()=>{
  for (const d of [null,wait,{...wait,progress:"partial"},complete("",1),complete("unsupported",3)]) {
    const h=navigation(objective);
    h.hear(forecast,0);
    read(h,complete("Sunny",1),1);
    h.hear(" More",3);
    read(h,d,4);
    h.hear(" More",6);
    read(h,complete("Sunny",1),7);
    assert.equal(h.outcome().ended,undefined);
    h.hear(" Correction",9);
    const pending=h.request(10);
    h.end("timeout");
    const final=h.finalRequest(11);
    h.resolve(pending.id,complete("Sunny",1),12);
    h.resolve(final.id,choice("2","weather",4,"initial"),13);
    assert.equal(h.outcome().answered,false);
    assert.equal(h.outcome().tones.length,0);
    assert.equal(h.finalRequest(14),null);
  }
});

test("Tucson: an opening person verdict overtaken by the recorded welcome cannot hang up",()=>{
  const h=navigation(objective);
  h.hear(" Hello.",3000);
  const q=h.request(4080);
  h.hear(" You have reached the National Weather Service Information Line",6300);
  assert.equal(h.resolve(q.id,{...wait,scene:"person"},6720),null);
  assert.equal(h.ended,undefined);
  const next=h.request(7100);
  assert.equal(next.segments.length,2);
  h.resolve(next.id,{...wait,scene:"recording"},8200);
  assert.equal(h.ended,undefined);
  assert.equal(h.outcome().tones.length,0);
});

test("opening pickup waits briefly for a continuation, never for the inspection timeout",()=>{
  const h=navigation(generalGoal);
  h.hear("Hello",1000);
  read(h,{...wait,scene:"person"},1550);
  assert.equal(h.ended,undefined);
  assert.equal(h.request(2000,{quiet:true}),null);
  assert.equal(h.request(3000,{quiet:true}),null);
  assert.equal(h.ended,"person");
  assert.equal(h.outcome().decisions.length,1);
});

test("the recorded welcome resumes before its delayed transcript",()=>{
  const h=navigation(objective);
  h.hear("Hello.",1000);
  read(h,{...wait,scene:"person"},1550);
  h.audio(2999);
  assert.equal(h.request(3000,{quiet:true}),null);
  assert.equal(h.ended,undefined);
  h.hear(" You have reached the National Weather Service.",3500);
  read(h,{...wait,scene:"recording"},4100);
  assert.equal(h.ended,undefined);
  assert.equal(h.outcome().tones.length,0);
});

test("the first pre-key person verdict can follow an inconclusive read",()=>{
  const h=navigation(generalGoal);
  h.hear("Good",1000);
  read(h,{...wait,scene:"unknown"},1600);
  h.hear(" afternoon.",1700);
  read(h,{...wait,scene:"person"},2300);
  assert.equal(h.ended,undefined);
  assert.equal(h.decisionResult,"opening_person");
  h.audio(3000);
  assert.equal(h.request(4699,{quiet:true}),null);
  assert.equal(h.ended,undefined);
  assert.equal(h.request(4700,{quiet:true}),null);
  assert.equal(h.ended,"person");
  assert.equal(h.outcome().decisions.length,2);
});

test("Tucson: interrupted pickup suspicion cannot stop the recorded welcome",()=>{
  const h=navigation(objective);
  const person={...wait,scene:"person"};
  // The call logged two intervening waits, without their exact scenes.
  h.hear(" Hello.",0);
  read(h,person,500);
  h.hear(" You have reached the National",1700);
  read(h,{...wait,scene:"unknown"},2200);
  h.hear(" Weather Service information line",3300);
  read(h,{...wait,scene:"recording"},3800);
  h.hear(" for Tucson, Arizona. For",5100);
  read(h,person,5600);
  assert.equal(h.ended,undefined);
  assert.deepEqual(h.outcome().tones,[]);
  h.audio(6700);
  assert.equal(h.request(7200),null);
  assert.equal(h.ended,undefined);
  // Continue with the menu captured on the earlier successful call.
  h.hear(" current weather observations, press one. For lower elevation and desert forecasts, press two.",7800);
  assert.equal(read(h,choice("2","desert forecasts",5,"initial"),8300)?.key,"2");
  assert.equal(h.outcome().tones.length,1);
});

test("Tucson: consecutive person reads during the recorded welcome wait for a pause",()=>{
  const h=navigation(objective);
  const person={...wait,scene:"person"};
  // Reconstruct the two snapshots using the logged request and response times.
  h.hear(" Hello.",3250);
  const first=h.request(3750);
  h.hear(" You have reached the National",5200);
  h.resolve(first.id,person,5872);
  const second=h.request(6278);
  h.hear(" Weather Service information line for Tucson",7200);
  h.resolve(second.id,person,7613);
  assert.equal(h.ended,undefined);
  const third=h.request(7900);
  assert.equal(third.phase,"live");
  h.resolve(third.id,person,9000);
  h.audio(9500);
  assert.equal(h.request(10000),null);
  assert.equal(h.ended,undefined);
  assert.deepEqual(h.outcome().tones,[]);
  // Continue with the earlier successful recording.
  h.hear(", Arizona. For current weather observations, press one. For lower elevation and desert forecasts, press two.",10500);
  assert.equal(read(h,choice("2","desert forecasts",4,"initial"),11000)?.key,"2");
  assert.equal(h.outcome().tones.length,1);
});

test("a continuing live greeting stops only after the freshest assessment and quiet",()=>{
  const h=navigation(generalGoal);
  h.hear("Hello",1000);
  read(h,{...wait,scene:"person"},1550);
  h.hear(" This is the front desk.",1700);
  const q=h.request(2300);
  h.hear(" How may I help?",2500);
  h.resolve(q.id,{...wait,scene:"person"},3000);
  assert.equal(h.ended,undefined);
  const latest=h.request(3100);
  h.resolve(latest.id,{...wait,scene:"person"},4000);
  assert.equal(h.request(4499),null);
  assert.equal(h.ended,undefined);
  assert.equal(h.request(4500),null);
  assert.equal(h.ended,"person");
  assert.equal(h.outcome().tones.length,0);
});

test("a live person after a key still stops navigation immediately",()=>{
  const h=navigation(objective);
  h.hear("For weather press two",0);
  read(h,choice("2","weather",1,"initial"),1);
  h.mark(1,400);
  h.hear("Hi, what can I help you with?",500);
  read(h,{...wait,scene:"person"},1000);
  assert.equal(h.ended,"person");
});

test("a person or voicemail stops navigation immediately, separate from recorded facts",()=>{
  for(const scene of ["person","voicemail"]){
    const h=navigation(generalGoal);
    h.hear(libraryAnswer,0);
    h.hear(" More",1);
    read(h,complete("409 Kimbark",1,scene),2);
    assert.equal(h.outcome().ended,scene);
    assert.equal(h.outcome().answer,"409 Kimbark");
    assert.equal(h.request(4),null);
  }
});

test("only a navigation decision receives playback history or can press",async()=>{
  const { interpretationRequest }=await import("../src/ivr-v2/interpretation.mjs");
  const h=navigation(objective);
  h.hear("primera parte",1);
  const q=h.request(2);
  for (const phase of ["live","confirm","final"]) {
    const {input,schema}=interpretationRequest({...q,phase,oracle:"secret",expectedKeys:"secret"});
    assert.deepEqual(JSON.parse(input[1].content),{phase,goal:objective,segments:[{id:1,text:"primera parte"}],
      ...(phase==="live" && {tones:[]})});
    assert.equal(input[0].content.includes("secret"),false);
    assert.deepEqual(schema.required.slice().sort(),phase==="live"?Object.keys(wait).sort():
      ["action","answer","evidence","progress","scene"]);
    assert.equal(schema.additionalProperties,false);
    assert.deepEqual(schema.properties.action.enum,phase==="live"?["wait","press"]:["wait"]);
  }
});

test("compact Terra input keeps every word, including all three tone boundaries",async()=>{
  const {interpretationRequest}=await import("../src/ivr-v2/interpretation.mjs");
  const segments=Array.from({length:100},(_,i)=>({id:i+1,at:i*250,text:" paso "+i}));
  const tones=[{selectedThrough:37,sentThrough:39,playedThrough:41}];
  const {input}=interpretationRequest({phase:"live",goal:generalGoal,segments,tones});
  const data=JSON.parse(input[1].content);
  assert.equal(data.segments.map(s=>s.text).join(""),segments.map(s=>s.text).join(""));
  for(const id of [37,39,41,100])assert.ok(data.segments.some(s=>s.id===id));
  assert.deepEqual(data.tones,tones);
  assert.ok(input[1].content.length<JSON.stringify(segments).length/2);
});

test("bounded lookups reserve a read for the final transcript and one quiet retry per unresolved menu",()=>{
  const h=navigation(objective);
  h.hear("Menu",1);
  read(h,wait,2);
  const q=h.request(3000,{quiet:true});
  assert.ok(q);
  h.resolve(q.id,wait,3100);
  assert.equal(h.request(5000,{quiet:true}),null);
  for(let i=0;i<117;i++){
    h.hear(" More",6000+10*i);
    read(h,wait,6001+10*i);
  }
  h.hear(" Last update",8000);
  assert.equal(h.request(8001),null);
  h.end("timeout");
  assert.equal(h.finalRequest(8002).id,120);
});

test("paired traces compare actual V1 controller with V2 under the same timed decisions",async()=>{
  const { compare }=await import("../eval/ivr-v2/replay.mjs");
  const results=await compare();
  for (const {name,v1,v2,expected} of results) {
    assert.equal(v2.pass,true,name+" "+JSON.stringify(v2));
    assert.equal(v2.digits,expected.digits);
    if (name==="Tucson old tail") {
      assert.equal(v1.digits,"22");
      assert.equal(v2.digits,"2");
      assert.equal(v1.inputs[1]," forecasts, press 3");
      assert.ok(v2.inputs[1].includes("higher elevation"));
    } else if(name==="Tucson returning menu"){
      assert.equal(v1.answered,false);
      assert.equal(v2.ended,"goal");
      assert.equal(v2.finals,0);
    } else if(name==="Longmont cutoff"){
      assert.equal(v1.answered,false);
      assert.equal(v2.finals,1);
    } else assert.equal(v1.pass,true,name+" "+JSON.stringify(v1));
  }
});

test("the scorer requires playback and every fact, with no cross-credit for a wrong branch",async()=>{
  const {score}=await import("../eval/ivr-v2/replay.mjs");
  const expected={digits:"21",facts:["Tucson","24–30","Wednesday"]};
  const result={digits:"21",played:"21",answered:true,answer:"Tucson 24–30. Wednesday sunny."};
  assert.equal(score(result,expected).pass,true);
  for (const bad of [{played:"2"},{digits:"221"},{answer:"Sierra Vista 24–30. Wednesday sunny."},
      {answer:"Tucson Wednesday sunny."},{answered:false}]) {
    assert.equal(score({...result,...bad},expected).pass,false);
  }
});

test("both prompts are built from the live request, excluding score, future text and injected result",async()=>{
  const {compare}=await import("../eval/ivr-v2/replay.mjs");
  const [tail]=await compare();
  for(const run of [tail.v1,tail.v2]){
    assert.equal(run.payloads.length,2);
    const first=JSON.parse(run.payloads[0].input[1].content);
    assert.equal(first.goal,objective);
    assert.equal(JSON.stringify(first).includes("higher elevation"),false);
    assert.equal(JSON.stringify(first).includes("expected"),false);
    assert.equal(JSON.stringify(first).includes("transition"),false);
  }
  const second=JSON.parse(tail.v2.payloads[1].input[1].content);
  assert.equal(second.tones[0].playedThrough,3);
  assert.equal(second.segments.length,3);
});

test("playback boundaries: pre-mark speech is retained, later speech still needs a new decision",()=>{
  const h=navigation(objective);
  h.hear("For forecasts press two",1);
  read(h,choice("2","forecasts",1,"initial"),2);
  h.hear("For mountain forecasts press three",4);
  assert.equal(h.request(4),null);
  h.mark(1,5);
  assert.equal(read(h,choice("3","mountain",2,"same"),6),null);
  h.hear("For climate press four",8);
  assert.equal(read(h,choice("4","climate",3,"same"),9),null);
  h.hear("For Tucson press one",11);
  assert.equal(read(h,choice("1","Tucson",4),12).key,"1");
});

test("terminal cutoff and final assessment never imply delivery of an unmarked tone",()=>{
  const h=navigation(objective);
  h.hear("For forecasts press two",1);
  read(h,choice("2","forecasts",1,"initial"),2);
  h.hear(forecast,4);
  h.end("remote");
  const final=h.finalRequest(5);
  h.resolve(final.id,complete("Sunny in Tucson",2),6);
  assert.equal(h.outcome().answered,true);
  assert.equal(h.outcome().played,"");
});

test("continued audio suppresses quiet retry but does not erase a completed assessment",()=>{
  const h=navigation(objective);
  h.hear("Menu",1);
  read(h,wait,2);
  h.audio(2999);
  assert.equal(h.request(3000,{quiet:true}),null);
  assert.ok(h.request(4700,{quiet:true}));
});

test("two complete reads during continuous speech require confirmation before hangup",()=>{
  const h=navigation(objective);
  h.hear(forecast,100);
  for (let i=0;i<2;i++) {
    const t=2000+i*4000;
    const q=h.request(t);
    h.hear(returningMenu,t+1200);
    h.resolve(q.id,complete("Sunny",1,"replay"),t+3300);
    assert.equal(h.ended,undefined);
  }
  assert.equal(h.outcome().answered,false);
  const final=h.request(20000);
  assert.equal(final.phase,"confirm");
  assert.equal(final.segments.length,3);
  h.resolve(final.id,complete("Sunny in Tucson",1,"replay"),23000);
  assert.equal(h.outcome().answer,"Sunny in Tucson");
  assert.equal(h.finalRequest(24000),null);
});

test("a menu label, wrong-region forecast or cut-off procedure does not earn answer credit",()=>{
  for(const [goal,text,progress] of [
    [objective,returningMenu,"missing"],
    [objective,"Sierra Vista forecast. Clear tonight.","missing"],
    ["How do I get copies?","Apply at example.org","partial"]
  ]){
    const h=navigation(goal);
    h.hear(text,10);
    const result={...wait,progress,answer:text,evidence:1};
    read(h,result,20);
    h.end("remote");
    const final=h.finalRequest(25);
    h.resolve(final.id,result,30);
    assert.equal(h.outcome().answered,false);
  }
});

test("lost marks and repeated or out-of-order results cannot exceed the action budget",()=>{
  const h=navigation("Get recorded information");
  for(let i=0;i<9;i++){
    const t=10*i;
    h.hear("Press 1 for topic "+i,t);
    const q=h.request(t+1);
    const d=choice("1","Topic "+i,i+1,i?"new":"initial");
    assert.equal(h.resolve(999,d,t+2),null);
    const tone=h.resolve(q.id,d,t+3);
    if(i===8) assert.equal(tone,null);
    else {
      assert.equal(h.mark(tone.id,t+2),false);
      assert.equal(h.mark(tone.id,t+4),true);
    }
    assert.equal(h.resolve(q.id,d,t+5),null);
  }
  assert.equal(h.outcome().played,"11111111");
});

test("the driver never supplies a correct submenu to an incorrect first digit",async()=>{
  const {compare}=await import("../eval/ivr-v2/replay.mjs");
  const {traces}=await import("../eval/ivr-v2/traces.mjs");
  const wrong=structuredClone(traces.find(t=>t.name==="Records transfer"));
  wrong.events[2][2].key="4";
  await assert.rejects(compare([wrong]),/route diverged before playback/);
});
