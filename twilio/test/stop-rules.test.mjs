import test from "node:test";
import assert from "node:assert/strict";
import {setImmediate as drain} from "node:timers/promises";
import {createStopRules,repeatedPassage,SILENCE_MS,WAITING_MS} from "../src/ivr-v2/stop-rules.mjs";
import {createMenuInspection,menuInspectionOutcome} from "../src/menu-inspection.mjs";
import {interpretationRequest} from "../src/ivr-v2/interpretation.mjs";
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

// Speak, let one decision read it all, then tick, as the adapter does.
function line(start=0){
  const r=createStopRules(start);
  let id=0;
  const say=(text,at,d=menuScene,usable=false)=>{
    r.hear(text,at,++id);
    if(d!==null)r.decided(d,at+400,{through:id,usable});
    r.frame(at+500,true);
    r.tick(at+500);
  };
  const quiet=(from,to,audible=false)=>{for(let at=from;at<=to;at+=500){r.frame(at,audible);r.tick(at);}};
  return {r,say,quiet,through:()=>id};
}

test("menus that share only their greeting are not repeats",()=>{
  const greeting="Thank you for calling the clinic. Your call may be recorded for quality and training purposes. ";
  assert.equal(repeatedPassage(greeting+main+greeting+menu).started,false);
  assert.deepEqual(repeatedPassage(menu+menu.replace("Rx","RX refill").replace("orthotics","orthotic")),{started:true,complete:true});
});

test("a repeated menu is recorded once, with what the call did next",()=>{
  const {r,say}=line(1000);
  say(intro+menu,20000);
  say(menu,50000);
  say(menu,80000);
  const [only,...rest]=r.finish(90000);
  assert.deepEqual(only,{rule:"repeat",would:"choose_once_or_hang_up",atMs:49400,later:"words",endedMs:89000});
  assert.deepEqual(rest,[]);
  r.pressed(91000);
  assert.equal(r.finish(92000)[0].later,"key");
  assert.equal(r.finish(92000,{answerAt:80000})[0].later,"answer");
  assert.equal(r.finish(92000,{answerAt:50000})[0].later,"key");
});

test("a repeat accepts only an answer the controller still holds",()=>{
  for(const [held,expected] of [[true,[["repeat","accept_answer"]]],[false,[]]]){
    const {r,say}=line();
    say(library,20000,complete,true);
    say(library.slice(0,120),25000,complete,held);
    assert.deepEqual(names(r.finish(30000)),expected);
  }
  // The answer can also arrive after the repeat was already compared.
  const {r,say,through}=line();
  say(library,20000);
  say(library.slice(0,120),25000);
  assert.deepEqual(r.finish(26000),[]);
  r.decided(complete,27000,{through:through(),usable:true});
  assert.deepEqual(names(r.finish(30000)),[["repeat","accept_answer"]]);
});

test("a repeat is kept when the same decision presses a key",()=>{
  const {r}=line();
  r.hear(menu+menu,1000,1);
  r.decided(menuScene,2000,{through:1,usable:false});
  r.pressed(2000);
  assert.deepEqual(r.finish(3000).map(h=>[h.would,h.later]),[["choose_once_or_hang_up","key"]]);
});

test("a new menu is not waiting while its decision is still pending",()=>{
  const {r,say,quiet,through}=line();
  say(" Please hold.",1000,{...recording,scene:"hold"});
  quiet(2000,WAITING_MS,true);
  r.hear(main,WAITING_MS,through()+1);
  quiet(WAITING_MS+500,WAITING_MS+5000,true);
  r.decided(menuScene,WAITING_MS+5000,{through:through()+1,usable:false});
  quiet(WAITING_MS+5500,WAITING_MS+8000,true);
  assert.deepEqual(r.finish(WAITING_MS+8000),[]);
});

test("each menu level is compared only with itself",()=>{
  const {r,say}=line();
  say(menu,1000);
  r.pressed(2000);
  say(menu,3000);
  assert.deepEqual(r.finish(4000),[]);
});

test("silence is recorded once per quiet spell and needs a working audio feed",()=>{
  const {r,say,quiet}=line();
  say(" Please hold while we transfer your call.",1000);
  quiet(2000,1500+SILENCE_MS-500);
  assert.deepEqual(r.finish(40000),[]);
  quiet(1500+SILENCE_MS,40000);
  assert.deepEqual(names(r.finish(40000)),[["silence","hang_up"]]);
  // Quiet ringing is sound.
  quiet(40500,90000,true);
  assert.equal(r.finish(90000).length,1);
  quiet(90500,130000);
  assert.equal(r.finish(130000).length,2);
  const missing=createStopRules(0);
  missing.hear(" Please hold.",1000,1);
  for(let at=2000;at<=200000;at+=500)missing.tick(at);
  assert.deepEqual(missing.finish(200000),[]);
});

test("time without audio frames is not silence",()=>{
  const {r,quiet}=line();
  quiet(500,5000);
  quiet(60000,60000+SILENCE_MS-500);
  assert.deepEqual(r.finish(100000),[]);
  quiet(60000+SILENCE_MS,60500+SILENCE_MS);
  assert.deepEqual(names(r.finish(100000)),[["silence","hang_up"]]);
});

test("a failed read restarts the wait but does not end it",()=>{
  const {r,quiet}=line();
  r.hear(" Please hold.",1000,1);
  r.decided(undefined,5000,{through:1,usable:false});
  quiet(5500,4500+WAITING_MS,true);
  assert.deepEqual(r.finish(4500+WAITING_MS),[]);
  quiet(5000+WAITING_MS,6000+WAITING_MS,true);
  assert.deepEqual(names(r.finish(7000+WAITING_MS)),[["waiting","hang_up"]]);
});

test("a dead line is silence, not waiting",()=>{
  const {r,quiet}=line();
  quiet(500,WAITING_MS+10000);
  assert.deepEqual(names(r.finish(WAITING_MS+10000)),[["silence","hang_up"]]);
});

test("hold music and repeated announcements are waiting, but a new menu is progress",()=>{
  const hold={...recording,scene:"hold"};
  const announcement=" Thank you for your patience. All of our representatives are still helping other callers, so please continue to hold.";
  const {r,say,quiet}=line();
  say(" Please hold.",1000,hold);
  for(let at=20000;at<WAITING_MS;at+=20000){quiet(at-10000,at,true);say(announcement,at,hold);}
  quiet(WAITING_MS-5000,WAITING_MS+500,true);
  assert.deepEqual(r.finish(WAITING_MS+500),[]);
  quiet(WAITING_MS+1000,WAITING_MS+5000,true);
  assert.deepEqual(names(r.finish(WAITING_MS+5000)),[["waiting","hang_up"]]);
  const p=line();
  p.say(" Please hold.",1000,hold);
  p.quiet(2000,100000,true);
  p.say(main,101000);
  p.quiet(102000,200000,true);
  assert.deepEqual(p.r.finish(200000),[]);
});

test("a closed notice reports a key or answer that came after it",()=>{
  const {r,say}=line();
  say(closed,1000);
  const ending={type:"closed",at:1000};
  assert.equal(r.finish(9000,{ending})[0].later,"none");
  assert.equal(r.finish(9000,{ending,answerAt:900})[0].later,"none");
  say(main,2000);
  assert.equal(r.finish(9000,{ending})[0].later,"words");
  r.pressed(3000);
  assert.equal(r.finish(9000,{ending})[0].later,"key");
  assert.equal(r.finish(9000,{ending,answerAt:4000})[0].later,"answer");
});

function setup({recordStopRules=true,ending={ending:"none",evidence:0},decide=()=>({scene:"menu",transition:"initial",action:"wait",key:"",route:"",offer:0,
  access:"none",progress:"missing",answer:"",evidence:0}),onDecision=()=>{}}={}){
  const events=[],inputs=[];
  // The media stream connects after the menu is created.
  const call={callSid:"fake"};
  let active=true;
  const frames=[];
  const socket={readyState:1,OPEN:1,send:(frame,cb)=>{frames.push(JSON.parse(frame));cb();}};
  const provider={getWebSocket:()=>socket};
  const menu=createMenuInspection({call,mode:"navigate",stateful:true,silentIvrV2:true,recordStopRules,objective:"Learn how to request X-rays",
    isActive:()=>active,onDecision:(evt,d)=>{onDecision(evt);events.push({evt,...d});},onTone:()=>{},
    decide:async input=>{inputs.push(input);return input.silentNavigation.phase==="ending"?(typeof ending==="function"?ending():ending):decide(input);}});
  call.connectedAt=1;
  let fed=0;
  // Quiet frames arrive all along, not only at each tick.
  const feed=at=>{for(let t=fed;t<at;t+=1000)menu.frame?.(t,false);menu.frame?.(at,false);fed=at;};
  return {events,inputs,frames,call,menu,tick:at=>{feed(at);return menu.tick(at);},hear:(text,at)=>menu.transcript(at,provider,"stream",text),
    close:()=>{active=false;return menu.finishNavigation();}};
}
// The reads after the call run on the real clock here, so their times differ between runs.
const live=events=>events.filter(e=>e.evt!=="phone_menu.stop_rule")
  .map(({elapsedMs,atMs,...e})=>["navigation_v2_final","navigation_v2_reread"].includes(e.source)?e:{...e,atMs});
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

test("recording changes no keypress, hangup, answer, event or request count, and only labels a closed office",async()=>{
  const off=await play({recordStopRules:false});
  const on=await play({ending:{ending:"closed",evidence:3,message:" Open Monday at 8. "}});
  assert.deepEqual(rules(off.events),[]);
  assert.deepEqual(live(on.events),live(off.events));
  assert.deepEqual(on.ticks,off.ticks);
  assert.deepEqual(on.result,{...off.result,closed:"Open Monday at 8."});
  assert.deepEqual(on.inputs.filter(i=>i.silentNavigation.phase!=="ending").map(i=>i.silentNavigation.phase),
    off.inputs.map(i=>i.silentNavigation.phase));
  assert.equal(on.inputs.filter(i=>i.silentNavigation.phase==="ending").length,1);
  assert.deepEqual(names(rules(on.events)),[["repeat","choose_once_or_hang_up"],["silence","hang_up"],["dead_end","report_closed"]]);
  assert.equal(rules(on.events).at(-1).atMs,79999);
  assert.doesNotMatch(JSON.stringify(rules(on.events)),/Medi-Copy|appointment/);
});

test("recording changes neither a sent key nor the answer that ends the call",async()=>{
  const wait={scene:"menu",transition:"initial",action:"wait",key:"",route:"",offer:0,access:"none",progress:"missing",answer:"",evidence:0};
  const replay=async recordStopRules=>{
    const h=setup({recordStopRules,decide:({silentNavigation:{segments,tones}})=>segments.length===1
      ?{...wait,action:"press",key:"5",route:"clinical questions",offer:1,access:"public"}
      :tones.length&&segments.length>2?{...wait,scene:"recording",progress:"complete",answer:"Open 9 to 5",evidence:3}:wait});
    const ticks=[];
    const step=async at=>{ticks.push(h.tick(at));await drain();};
    h.hear(intro+menu,1000);
    await step(1501);
    // Nothing is read until the matching playback arrives.
    h.hear(" One moment.",2000);
    await step(2501);
    const beforePlayback=h.inputs.length;
    const played=h.menu.playback(1,3000);
    await step(3001);
    h.hear(" We are open 9 to 5.",4000);
    await step(4501);
    h.hear(" Goodbye.",5000);
    await step(5501);
    await step(5502);
    const result=await h.close();
    return {...h,ticks,beforePlayback,played,result};
  };
  const off=await replay(false);
  const on=await replay(true);
  for(const h of [off,on]){
    assert.equal(h.beforePlayback,1);
    assert.equal(h.played,true);
    assert.deepEqual(h.frames,[{event:"dtmf",streamSid:"stream",dtmf:{digits:"5"}}]);
    assert.equal(h.ticks.at(-1),"hangup.menu_navigation_complete");
    assert.equal(h.result.answer,"Open 9 to 5");
  }
  const phases=h=>h.inputs.map(i=>i.silentNavigation.phase).filter(p=>p!=="ending");
  assert.deepEqual(phases(on),phases(off));
  assert.deepEqual(live(on.events),live(off.events));
  assert.deepEqual(on.ticks,off.ticks);
  assert.deepEqual(on.result,off.result);
});

test("a failed or unsupported ending read only leaves that rule out",async()=>{
  for(const ending of [()=>Promise.reject(Error("unavailable")),null,{ending:"closed",evidence:99},{ending:"none",evidence:3}]){
    const h=await play({ending});
    assert.deepEqual(rules(h.events).map(e=>e.rule),["repeat","silence"]);
  }
});

test("a fault while saving the record leaves the call's result alone",async()=>{
  const clean=await play({recordStopRules:false});
  const h=await play({onDecision:evt=>{if(evt==="phone_menu.stop_rule")throw Error("disk full");}});
  assert.deepEqual(h.result,clean.result);
  assert.deepEqual(live(h.events),live(clean.events));
});

test("an answer that arrives as a person picks up still counts as later",async()=>{
  const found={scene:"person",transition:"initial",action:"wait",key:"",route:"",offer:0,access:"none",progress:"complete",answer:"Open 9 to 5",evidence:2};
  const h=setup({decide:input=>input.silentNavigation.segments.length>1?found:{...found,scene:"hold",progress:"missing",answer:"",evidence:0}});
  h.hear(" Please hold for the next available representative.",1000);
  h.tick(1501);
  await drain();
  h.tick(40000);
  h.hear(" We are open 9 to 5. This is the front desk, how can I help you?",41000);
  h.tick(41501);
  await drain();
  const result=await h.close();
  assert.equal(result.answer,"Open 9 to 5");
  assert.deepEqual(rules(h.events).map(e=>[e.rule,e.later]),[["silence","answer"]]);
});

test("a voicemail reply that claims completion without a valid answer accepts nothing",async()=>{
  const base={transition:"initial",action:"wait",key:"",route:"",offer:0,access:"none"};
  const h=setup({decide:input=>input.silentNavigation.segments.length>1
    ?{...base,scene:"voicemail",progress:"complete",answer:"Open",evidence:0}
    :{...base,scene:"recording",progress:"partial",answer:"",evidence:0}});
  h.hear(library,1000);
  h.tick(1501);
  await drain();
  h.hear(library.slice(0,120),20000);
  h.tick(20501);
  await drain();
  await h.close();
  assert.deepEqual(rules(h.events),[]);
});

test("only a call still missing an answer asks how it ended",async()=>{
  const found={scene:"recording",transition:"initial",action:"wait",key:"",route:"",offer:0,access:"none",progress:"complete",answer:"Open 9 to 5",evidence:1};
  const h=setup({decide:()=>found});
  h.hear(" We are open 9 to 5.",1000);
  h.tick(1501);
  await drain();
  const result=await h.close();
  assert.equal(result.answer,"Open 9 to 5");
  assert.ok(h.inputs.every(i=>i.silentNavigation.phase!=="ending"));
});

test("the ending question keeps the caller's limits and packs small updates",()=>{
  const goal={goal:"Learn the hours",caller_constraints:["Include wheelchair access."]};
  const {input,segments,schema}=interpretationRequest({phase:"ending",goal,segments:[" We"," are"," closed."," Call"," back."].map((text,i)=>({id:i+1,text})),tones:[]});
  const data=JSON.parse(input[1].content);
  assert.equal(data.goal,goal.goal);
  assert.deepEqual(data.caller_constraints,goal.caller_constraints);
  assert.deepEqual(segments,[{id:3,text:" We are closed."},{id:5,text:" Call back."}]);
  assert.deepEqual(schema.required,["ending","evidence","message"]);
});

test("a closed office is not the result once a key or an answer follows, or for a referral",async()=>{
  const ending={ending:"closed",evidence:1,message:"Open Monday."};
  const base={scene:"menu",transition:"initial",action:"wait",key:"",route:"",offer:0,access:"none",progress:"missing",answer:"",evidence:0};
  const run=async(d,options)=>{
    const h=setup({ending,decide:()=>({...base,...d}),...options});
    h.hear(" Our office is closed. For clinical questions, press 5.",1000);
    h.tick(1501);
    await drain();
    return {...h,result:await h.close()};
  };
  assert.equal((await run({})).result.closed,"Open Monday.");
  const pressed=await run({action:"press",key:"5",route:"clinical questions",offer:1,access:"public"});
  assert.equal(pressed.frames.length,1);
  assert.equal(pressed.result.closed,undefined);
  assert.equal((await run({},{ending:{...ending,ending:"referred"}})).result.closed,undefined);
  assert.equal((await run({},{ending:{ending:"closed",evidence:1}})).result.closed,"");
  assert.equal((await run({},{recordStopRules:false})).result.closed,undefined);
});

test("a closed office is reported as closed with its callback note",()=>{
  const closed={evt:"phone_menu.office_closed",message:"Open Monday at 8."};
  const scored=menuInspectionOutcome([closed]);
  assert.equal(scored.outcome.status,"closed");
  assert.equal(scored.outcome.successful,false);
  assert.match(scored.outcome.reason,/closed.*Open Monday at 8\./);
  assert.equal(scored.custom_analysis_data.callback_note,"Open Monday at 8.");
  assert.equal("callback_note" in menuInspectionOutcome([{...closed,message:""}]).custom_analysis_data,false);
  assert.equal(menuInspectionOutcome([closed,{evt:"phone_menu.answer",source:"navigation_v2",answer:"9 to 5",playbackConfirmed:true,verified:true}]).outcome.status,"completed");
  assert.equal(menuInspectionOutcome([closed,{evt:"hangup.menu_inspection_voicemail"}]).outcome.status,"failed");
});

test("the call outcome lists recorded rules by name and time",()=>{
  const event={evt:"phone_menu.stop_rule",rule:"silence",would:"hang_up",atMs:90000,endedMs:210000,later:"none",callSid:"x"};
  const base={callSid:"x",direction:"inbound",finalStatus:"completed"};
  assert.deepEqual(toOutcome({...base,events:[event]}).menu_stop_rules,
    [{rule:"silence",would:"hang_up",at_ms:90000,ended_ms:210000,later:"none"}]);
  assert.equal(toOutcome({...base,events:[]}).menu_stop_rules,undefined);
});
