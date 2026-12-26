import test from "node:test";
import assert from "node:assert/strict";
import {setImmediate as drain} from "node:timers/promises";
import {createStopRules,repeatedPassage,SILENCE_MS,WAITING_MS} from "../src/ivr-v2/stop-rules.mjs";
import {createMenuInspection} from "../src/menu-inspection.mjs";
import {toOutcome} from "../src/mcp.mjs";

// From the December 23 and 25 recordings.
const intro="To improve your future call and experience, please ask our team to update your contact information.";
const menu=" To schedule, reschedule, or confirm an appointment, please press three. For Rx refills, please press four."+
  " For clinical and post-op questions, please press five. For surgery scheduling, please press six. To follow up on orthotics"+
  " or diabetic shoe orders, please press seven. To make a payment on your bill or questions about a bill, please press eight."+
  " For medical records, please press nine. To repeat this menu, press zero. To go to the main menu, press the star key";
const main="If you know your party's extension, please press one. For clinic information including address and fax numbers, please press two."+
  " If you are medical professional calling on behalf of a patient, please press three. If you are a new patient, press four."+
  " If you are a current or prior patient, press five. For all non-patient inquiries, press six.";
const library=" La biblioteca se ubica en cuatrocientos nueve en la calle Kinbark, entre la calle tres y la cuatro. Estamos abiertos"+
  " de lunes a jueves, de las nueve hasta las ocho, viernes y sábado, de las nueve hasta las cinco. Para dejar un recado, marque el número dos.";
const closed=" Thank you for calling Medi-Copy. Our office is currently closed to honor this observed holiday. Please call back during our normal business hours.";
const recording={scene:"recording",progress:"missing",answer:""};
const complete={scene:"recording",progress:"complete",answer:"409 Kimbark"};
const menuScene={scene:"menu",progress:"missing",answer:""};
const names=hits=>hits.map(h=>[h.rule,h.would]);

test("a menu counts as repeated only once its second pass finishes",()=>{
  assert.deepEqual(repeatedPassage(main),{started:false,complete:false});
  assert.deepEqual(repeatedPassage(intro+menu),{started:false,complete:false});
  assert.deepEqual(repeatedPassage(intro+menu+menu.slice(0,150)),{started:true,complete:false});
  assert.deepEqual(repeatedPassage(intro+menu+menu),{started:true,complete:true});
  assert.deepEqual(repeatedPassage(library+library),{started:true,complete:true});
});

test("a repeated menu is recorded once, with what the call did next",()=>{
  const r=createStopRules(1000);
  r.hear(intro+menu,20000);
  r.tick(20500);
  r.hear(menu,50000);
  r.tick(50500);
  r.tick(51000);
  r.hear(menu,80000);
  r.tick(80500);
  assert.deepEqual(r.finish(90000),[{rule:"repeat",would:"choose_once_or_hang_up",atMs:49500,later:"words",endedMs:89000}]);
  r.pressed(91000);
  assert.equal(r.finish(92000)[0].later,"key");
  assert.equal(r.finish(92000,{answer:"Found later"})[0].later,"answer");
});

test("a repeat after a complete answer would accept it as soon as it starts",()=>{
  const r=createStopRules(0);
  r.hear(library,20000);
  r.decided(complete,21000);
  r.tick(21000);
  r.hear(library.slice(0,120),25000);
  r.tick(25500);
  assert.deepEqual(names(r.finish(30000)),[["repeat","accept_answer"]]);
});

test("each menu level is compared only with itself",()=>{
  const r=createStopRules(0);
  r.hear(menu,1000);
  r.tick(1500);
  r.pressed(2000);
  r.hear(menu,3000);
  r.tick(3500);
  assert.deepEqual(r.finish(4000),[]);
});

test("true silence is recorded once per quiet spell, and sound without words is not silence",()=>{
  const r=createStopRules(0);
  r.hear(" Please hold while we transfer your call.",1000);
  r.tick(1000+SILENCE_MS-1);
  assert.deepEqual(r.finish(40000),[]);
  r.tick(1000+SILENCE_MS);
  r.tick(1000+SILENCE_MS+500);
  assert.deepEqual(names(r.finish(40000)),[["silence","hang_up"]]);
  r.audio(50000);
  r.tick(60000);
  assert.equal(r.finish(60000).length,1);
  assert.equal(r.finish(60000)[0].later,"none");
  r.tick(50000+SILENCE_MS);
  assert.equal(r.finish(90000).length,2);
});

test("hold music and hold announcements do not count as progress, but a new menu does",()=>{
  const run=end=>{
    const r=createStopRules(0);
    r.hear(" Please hold.",1000);
    r.decided({...recording,scene:"hold"},2000);
    for(let at=5000;at<=end;at+=5000){
      r.audio(at);
      if(at===60000)r.hear(" Your call is important to us.",at);
      r.tick(at);
    }
    return r;
  };
  assert.deepEqual(run(WAITING_MS).finish(WAITING_MS),[]);
  const r=run(WAITING_MS+5000);
  assert.deepEqual(names(r.finish(WAITING_MS+5000)),[["waiting","hang_up"]]);
  const p=run(100000);
  p.hear(main,101000);
  p.decided(menuScene,102000);
  for(let at=105000;at<=200000;at+=5000){p.audio(at);p.tick(at);}
  assert.deepEqual(p.finish(200000),[]);
});

function setup({recordStopRules=true,ending={ending:"none",evidence:0},decide=()=>({scene:"menu",transition:"initial",action:"wait",key:"",route:"",offer:0,
  access:"none",progress:"missing",answer:"",evidence:0})}={}){
  const events=[],inputs=[];
  // The media stream connects after the menu is created.
  const call={callSid:"fake"};
  let active=true;
  const provider={getWebSocket:()=>({readyState:1,OPEN:1,send:(_,cb)=>cb()})};
  const menu=createMenuInspection({call,mode:"navigate",stateful:true,silentIvrV2:true,recordStopRules,objective:"Learn how to request X-rays",
    isActive:()=>active,onDecision:(evt,d)=>events.push({evt,...d}),onTone:()=>{},
    decide:async input=>{inputs.push(input);return input.silentNavigation.phase==="ending"?(typeof ending==="function"?ending():ending):decide(input);}});
  call.connectedAt=1;
  return {events,inputs,call,tick:at=>menu.tick(at),hear:(text,at)=>menu.transcript(at,provider,"stream",text),
    close:()=>{active=false;return menu.finishNavigation();}};
}
const live=events=>events.filter(e=>e.evt!=="phone_menu.stop_rule").map(({elapsedMs,...e})=>e);
const rules=events=>events.filter(e=>e.evt==="phone_menu.stop_rule");

async function play(options){
  const h=setup(options);
  h.hear(intro+menu,1000);
  for(const at of [1501,2002]){h.tick(at);await drain();}
  h.hear(menu,30000);
  const ticks=[];
  for(const at of [30501,31002,70000]){ticks.push(h.tick(at));await drain();}
  h.hear(closed,80000);
  h.tick(80501);
  await drain();
  const result=await h.close();
  return {...h,ticks,result};
}

test("recording changes no keypress, hangup, answer, event or request count",async()=>{
  const off=await play({recordStopRules:false});
  const on=await play({ending:{ending:"closed",evidence:3}});
  assert.deepEqual(rules(off.events),[]);
  assert.deepEqual(live(on.events),live(off.events));
  assert.deepEqual(on.ticks,off.ticks);
  assert.deepEqual(on.result,off.result);
  assert.deepEqual(on.inputs.filter(i=>i.silentNavigation.phase!=="ending").map(i=>i.silentNavigation.phase),
    off.inputs.map(i=>i.silentNavigation.phase));
  assert.equal(on.inputs.filter(i=>i.silentNavigation.phase==="ending").length,1);
  assert.deepEqual(names(rules(on.events)),[["repeat","choose_once_or_hang_up"],["silence","hang_up"],["dead_end","report_closed"]]);
  assert.equal(rules(on.events).at(-1).atMs,79999);
  assert.doesNotMatch(JSON.stringify(rules(on.events)),/Medi-Copy|appointment/);
});

test("a failed or unsupported ending read only leaves that rule out",async()=>{
  for(const ending of [()=>Promise.reject(Error("unavailable")),null,{ending:"closed",evidence:99},{ending:"none",evidence:3}]){
    const h=await play({ending});
    assert.deepEqual(rules(h.events).map(e=>e.rule),["repeat","silence"]);
  }
});

test("the call outcome lists recorded rules by name and time",()=>{
  const event={evt:"phone_menu.stop_rule",rule:"silence",would:"hang_up",atMs:90000,endedMs:210000,later:"none",callSid:"x"};
  const base={callSid:"x",direction:"inbound",finalStatus:"completed"};
  assert.deepEqual(toOutcome({...base,events:[event]}).menu_stop_rules,
    [{rule:"silence",would:"hang_up",at_ms:90000,ended_ms:210000,later:"none"}]);
  assert.equal(toOutcome({...base,events:[]}).menu_stop_rules,undefined);
});
