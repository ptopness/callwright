import test from "node:test";
import assert from "node:assert/strict";
import {setImmediate as drain} from "node:timers/promises";
import {createMenuInspection,menuInspectionOutcome,menuObjectives} from "../src/menu-inspection.mjs";
import {objective,forecast,returningMenu} from "./fixtures/tucson.mjs";
import {generalGoal} from "./fixtures/longmont.mjs";
import {decideMenu} from "../src/menu-decision.mjs";
import {toOutcome} from "../src/mcp.mjs";
import {interpretationRequest} from "../src/ivr-v2/interpretation.mjs";

const choice={scene:"menu",transition:"initial",action:"press",key:"2",route:"weather",offer:1,
  access:"public",progress:"missing",answer:"",evidence:0};
const wait={...choice,action:"wait",access:"none",key:"",route:"",offer:0};
const answer={...wait,scene:"recording",progress:"complete",answer:"Sunny in Tucson",evidence:1};

function setup(decide,extra={},write=cb=>cb()){
  const events=[],inputs=[],digits=[];
  const call={callSid:"fake",connectedAt:1};
  let active=true;
  const socket={readyState:1,OPEN:1,send(frame,cb){digits.push(JSON.parse(frame).dtmf.digits);write(cb)}};
  const provider={getWebSocket:()=>socket};
  const menu=createMenuInspection({call,mode:"navigate",stateful:true,silentIvrV2:true,objective,
    isActive:()=>active,onDecision:(evt,d)=>events.push({evt,...d}),onTone:()=>events.push({evt:"phone_menu.tone_queued"}),
    decide:input=>{inputs.push(input);return decide(input);},...extra});
  const hear=(text,now=1)=>menu.transcript(now,provider,"stream",text);
  const close=()=>{active=false;return menu.finishNavigation();};
  return {menu,hear,close,events,inputs,digits,provider,call};
}

test("Tucson: explain each proposed 1 against the exact model snapshot without changing execution",async()=>{
  for (const [offer,transition,access,failures] of [
    [1,"initial","public",["offer_not_in_snapshot"]],
    [2,"new","public",["transition_mismatch"]],
    [1,"new","public",["transition_mismatch","offer_not_in_snapshot"]],
    [2,"initial","restricted",["non_public"]],
    [2,"initial","public",[]],
  ]) {
    const response=Promise.withResolvers();
    let sent;
    const h=setup(input=>decideMenu(input,{model:"offline",apiKey:"offline",fetchImpl:async(_,opts)=>{
      sent=JSON.parse(JSON.parse(opts.body).input[1].content);
      return response.promise;
    }}));
    h.hear("For current weather ");
    h.hear("observations, press 1.");
    h.menu.tick(501);
    h.hear(" For lower elevation and desert forecasts, press 2.",650);
    response.resolve({ok:true,json:async()=>({output_text:JSON.stringify({
      ...choice,key:"1",route:"current observations",offer,transition,access
    })})});
    await drain();
    assert.deepEqual(h.digits,failures.length?[]:["1"]);
    const result=h.events.find(e=>e.evt==="phone_menu.decision_result");
    assert.equal(result.reason,failures.length?(access==="restricted"?"ineligible":"no_new_offer"):"queued");
    assert.doesNotMatch(JSON.stringify(h.events),/current observations|current weather|desert forecasts/);
    assert.deepEqual(sent.segments,[{id:2,text:"For current weather observations, press 1."}]);
    assert.equal(h.call.navigationProposals.length,1);
    const [p]=h.call.navigationProposals;
    assert.deepEqual(p.segments,sent.segments);
    assert.equal(p.request,result.request);
    assert.equal(p.reason,result.reason);
    assert.equal(p.digit,"1");
    assert.equal(p.route,"current observations");
    assert.equal(p.transition,transition);
    assert.equal(p.expectedTransition,"initial");
    assert.equal(p.rawOffer,offer);
    assert.equal(p.offer,offer===1?0:2);
    assert.deepEqual(p.failures,failures);
  }
});

test("Foot & Ankle: separate the information goal from caller limits in all three Terra reads",async()=>{
  const summary="Learn how an existing patient can request copies of prior X-rays.";
  const limit="Stay silent. End on live transfer. No personal details, records request, voicemail, callback or redial.";
  for(const opening_ask of [summary,"Include requirements for an online request."]){
    const constraints=[limit,"Never select billing."];
    const options=menuObjectives({request:{summary,opening_ask},constraints});
    assert.equal(options.objective,[summary,opening_ask,...constraints].join("\n"));
    const bodies=[];
    const h=setup(input=>decideMenu(input,{model:"offline",apiKey:"offline",fetchImpl:async(_,opts)=>{
      bodies.push(JSON.parse(opts.body));
      return {ok:true,json:async()=>({output_text:JSON.stringify(answer)})};
    }}),options);
    constraints.pop();
    h.hear("For medical records, please press nine.");
    h.menu.tick(501);
    await drain();
    h.hear(" To repeat this menu",600);
    h.menu.tick(1100);
    await drain();
    h.hear(" press zero.",1200);
    h.menu.tick(1700);
    h.hear(" To go to the main menu",1800);
    await drain();
    await h.close();
    assert.deepEqual(bodies.map(b=>JSON.parse(b.input[1].content).phase),["live","live","confirm","final"]);
    for(const b of bodies){
      const data=JSON.parse(b.input[1].content);
      assert.equal(data.goal,opening_ask===summary?summary:summary+"\n"+opening_ask);
      assert.deepEqual(data.caller_constraints,[limit,"Never select billing."]);
      assert.equal(b.input[0].content.includes(limit),false);
      assert.equal(b.input[0].content.includes(summary),false);
      if(data.phase==="final")assert.equal(b.text.format.schema.properties.action,undefined);
      if(data.phase==="confirm")assert.deepEqual(b.text.format.schema.properties.action.enum,["wait"]);
    }
    assert.deepEqual(h.digits,[]);
  }
});

test("V2 keeps required facts in constraints and legacy jobs ignore empty entries",()=>{
  const summary="What are the opening hours?";
  const detail="Also confirm wheelchair access.";
  const request={summary,opening_ask:summary};
  const options=menuObjectives({request,constraints:["",detail]});
  assert.equal(options.objective,[summary,summary,detail].join("\n"));
  assert.deepEqual(options.silentObjective,{goal:summary,caller_constraints:[detail]});
  assert.equal(menuObjectives({request}).silentObjective,summary);
});

test("V2 is opt-in only for inquiries and unpinned, silent autonomous navigation",()=>{
  assert.equal(typeof setup(()=>wait).menu.finishNavigation,"function");
  for(const extra of [{mode:"inquiry"},{mode:"inquiry",option:"Parts"},{mode:"inquiry",wrongNumber:true}])
    assert.equal(typeof setup(()=>wait,extra).menu.finishNavigation,"function");
  for(const extra of [{mode:"auto"},{mode:"inspect"},{mode:"inquiry",silentIvrV2:false},{mode:"off"},
    {option:"2"},{sequence:"321"},{phoneNumber:true},{wrongNumber:true},{pin:{key:"1",prompt:"a"}},
    {silentIvrV2:false},{stateful:false}])
    assert.equal(setup(()=>wait,extra).menu.finishNavigation,undefined);
});

test("two complete reads survive returning menu and further audio without a verifier",async()=>{
  const h=setup(()=>answer);
  h.hear(forecast);
  h.menu.tick(501);
  await drain();
  assert.equal(h.menu.tick(1000),null);
  h.hear(returningMenu,1100);
  h.menu.tick(1600);
  h.menu.audio(1700);
  await drain();
  assert.equal(h.menu.tick(2000),"hangup.menu_navigation_complete");
  assert.equal((await h.close()).answer,answer.answer);
  assert.equal(h.inputs.length,2);
  assert.ok(h.inputs.every(x=>x.silentNavigation.phase==="live" && !x.verifyRoute));
  assert.deepEqual(h.digits,[]);
});

for(const terminal of ["timeout","goal"]) test("closing correction after "+terminal+" only updates the final read",async()=>{
  let active=true;
  const h=setup(({silentNavigation:q})=>q.phase==="final"
    ? {...answer,answer:"Closes at 6 pm",evidence:q.segments.length}
    : {...answer,answer:"Closes at 4 pm"}, {isActive:()=>active,objective:"When do they close?"});
  h.hear("We close at 4 pm.");
  h.menu.tick(501);
  await drain();
  if(terminal==="goal"){
    h.hear(" Today.",600);
    h.menu.tick(1100);
    await drain();
    assert.equal(h.menu.tick(1200),"hangup.menu_navigation_complete");
  }else assert.equal(h.menu.tick(300001),"hangup.menu_inspection_timeout");
  active=false; // provider is ending but the stream is still delivering text
  h.hear(" Correction, 6 pm.",300002);
  h.menu.tick(301000);
  const closing=h.close();
  h.hear(" Press 2.",301001);
  const done=await closing;
  assert.equal(done.answer,"Closes at 6 pm");
  assert.equal(done.recovered,true);
  assert.deepEqual(h.inputs.map(x=>x.silentNavigation.phase),
    terminal==="goal"?["live","live","final"]:["live","final"]);
  assert.equal(h.inputs.at(-1).silentNavigation.segments.at(-1).text," Correction, 6 pm.");
  assert.deepEqual(h.digits,[]);
});

test("speech between the second complete decision and the hangup tick is checked while still connected",async()=>{
  const h=setup(({silentNavigation:q})=>q.phase==="confirm"
    ? {...wait,scene:"recording",progress:"partial"}
    : {...answer,answer:"Closes at 4 pm"});
  h.hear("We close at 4 pm.");
  h.menu.tick(501);
  await drain();
  h.hear(" Today.",600);
  h.menu.tick(1100);
  await drain();
  h.hear(" Correction, the new closing time is",1250);
  assert.equal(h.menu.tick(1600),null);
  assert.equal(h.menu.tick(1800),null);
  await drain();
  assert.deepEqual(h.inputs.map(x=>x.silentNavigation.phase),["live","live","confirm"]);
  assert.ok(h.events.some(e=>e.source==="navigation_v2_confirm"&&e.reason==="resume"));
  assert.equal(h.menu.tick(2300),null);
  assert.equal(h.inputs.at(-1).silentNavigation.phase,"live");
  assert.deepEqual(h.digits,[]);
});

test("late inference cannot send, and a failed final read never invents an answer",async()=>{
  const p=Promise.withResolvers();
  const h=setup(input=>input.silentNavigation?.phase!=="live"?Promise.reject(Error("unavailable")):p.promise);
  h.hear("press two for weather");
  h.menu.tick(501);
  assert.equal(h.menu.tick(300001),"hangup.menu_inspection_timeout");
  const done=await h.close();
  p.resolve(choice);
  await drain();
  assert.equal(h.inputs[0].signal.aborted,true);
  assert.equal(done.answer,undefined);
  assert.deepEqual(h.digits,[]);
  assert.deepEqual(h.inputs.map(i=>i.silentNavigation.phase),["live","final","reread"]);
});

for (const gap of ["person","wait","error"]) test(`pickup after an intervening ${gap} stops once on quiet without dialing`,async()=>{
  const h=setup(({silentNavigation:q})=>{
    if(q.id!==2 || gap==="person") return {...wait,scene:"person"};
    if(gap==="error") throw Error("timeout");
    return {...wait,scene:"unknown"};
  });
  for (const [at,text] of [[1,"Hello"],[801,", front desk"],[1601,", can I help you?"]]) {
    h.hear(text,at);
    h.menu.tick(at+500);
    await drain();
  }
  assert.equal(h.menu.tick(3300),null);
  // An unclear read clears the first suspicion, so the last one is read again.
  const again=gap==="wait";
  if(again){
    assert.equal(h.menu.tick(3301),null);
    await drain();
  }
  assert.equal(h.menu.tick(again?3802:3301),"hangup.menu_inspection_stopped");
  h.menu.tick(4000);
  assert.equal(h.events.filter(e=>e.evt==="phone_menu.human_answered").length,1);
  assert.equal(h.inputs.length,again?4:3);
  assert.deepEqual(h.digits,[]);
});

test("opening suspicion is read again on quiet, then stops and logs the pickup exactly once",async()=>{
  const h=setup(()=>({...wait,scene:"person"}));
  h.hear("Hello");
  h.menu.tick(501);
  await drain();
  assert.equal(h.menu.tick(1100),null);
  assert.equal(h.menu.tick(2500),null);
  await drain();
  assert.equal(h.menu.tick(3001),"hangup.menu_inspection_stopped");
  h.menu.tick(3500);
  assert.equal(h.events.filter(e=>e.evt==="phone_menu.human_answered").length,1);
  assert.equal(h.inputs.length,2);
  assert.deepEqual(h.digits,[]);
});

test("only the post-call V2 reads can wait 20 seconds",async t=>{
  const deadlines=[];
  t.mock.method(AbortSignal,"timeout",ms=>{
    deadlines.push(ms);
    return new AbortController().signal;
  });
  const signal=new AbortController();
  const requests=[];
  const options={model:"offline",apiKey:"offline",fetchImpl:async(_,req)=>{
    requests.push(req.signal);
    return {ok:true,json:async()=>({output_text:JSON.stringify(wait)})};
  }};
  for(const phase of ["live","confirm","final","reread"]){
    await decideMenu({mode:"navigate",silentNavigation:{phase,goal:generalGoal,
      segments:[{id:1,text:"La biblioteca"}],tones:[]},
      signal:["final","reread"].includes(phase)?undefined:signal.signal},options);
  }
  await decideMenu({mode:"auto",transcript:"Hello"},options);
  signal.abort();
  assert.deepEqual(requests.map(s=>s.aborted),[true,true,false,false,false]);
  assert.deepEqual(deadlines,[8000,8000,20000,20000,8000]);
});

const guardian="Under 17, come with a parent or legal guardian.";
for(const last of ["timeout","unavailable","partial","missing","unchanged","unfinished","corrected","invalid"]){
  test("Longmont: repeated recording after confirmation, final read "+last,async()=>{
    const h=setup(({silentNavigation:q})=>{
      if(q.phase==="live")return {...answer,answer:"Earlier summary"};
      if(q.phase==="confirm")return {...answer,answer:guardian,evidence:3};
      if(last==="timeout")throw new DOMException("Timed out","TimeoutError");
      if(last==="unavailable")throw Error("Menu decision HTTP 503");
      if(last==="invalid")return {change:"corrected",answer:"Unsupported",evidence:999};
      if(last==="unchanged"||last==="unfinished")return {change:last==="unchanged"?"none":last,answer:"",evidence:0};
      if(last==="corrected")return {change:"corrected",answer:"Updated eligibility",evidence:4};
      return {...wait,progress:last};
    },{objective:generalGoal});
    h.hear("Para obtener una tarjeta de la biblioteca, por favor visítenos en persona");
    h.menu.tick(501);
    await drain();
    h.hear(" y presente su identificación con foto y un comprobante de domicilio.",600);
    h.menu.tick(1100);
    await drain();
    h.hear(" Para menores de diecisiete años, también, por favor venga acompañado por un padre, madre o guardián legal.",1200);
    h.menu.tick(1700);
    h.hear(" Este mensaje se repite. La biblioteca se ubica en cuatrocientos nueve",1800);
    await drain();
    assert.equal(h.menu.tick(2400),"hangup.menu_navigation_complete");
    const result=await h.close();
    const failed=last==="timeout"||last==="unavailable";
    assert.equal(result.answer,last==="corrected"?"Updated eligibility":guardian);
    assert.equal(result.verified,["unchanged","corrected"].includes(last));
    assert.equal(result.recovered,last==="corrected");
    const scored=menuInspectionOutcome([...h.events,{evt:"phone_menu.answer",...result}]);
    assert.equal(scored.outcome.status,result.verified?"completed":"answered_unverified");
    assert.equal(scored.outcome.successful,result.verified?true:null);
    assert.equal(scored.custom_analysis_data.recorded_answer,result.answer);
    assert.deepEqual(h.inputs.map(i=>i.silentNavigation.phase),["live","live","confirm","final"]);
    assert.deepEqual(h.digits,[]);
    if(failed){
      assert.ok(h.events.some(e=>e.source==="navigation_v2_final"&&e.reason==="retained_after_error"));
    }
  });
}

test("only a committed pair can survive a closing fragment and unavailable recovery",async()=>{
  for(const committed of [true,false]){
    const h=setup(({silentNavigation:q})=>{
      if(q.phase==="final")throw Error("Network unavailable");
      return {...answer,answer:guardian};
    },{objective:generalGoal});
    h.hear("Para menores de diecisiete años, venga acompañado por un padre, madre o guardián legal.");
    h.menu.tick(501);
    await drain();
    if(committed){
      h.hear(" Este mensaje se repite.",600);
      h.menu.tick(1100);
      await drain();
      assert.equal(h.menu.tick(1600),"hangup.menu_navigation_complete");
    }
    h.hear(" La biblioteca",1700);
    const result=await h.close();
    assert.equal(result.answer,committed?guardian:undefined);
    assert.equal(result.recovered,false);
    assert.equal(h.inputs.filter(i=>i.silentNavigation.phase==="final").length,1);
  }
});

test("clinic: a pair that never passed confirmation is dropped, saved privately and explained",async()=>{
  const wrong="Press 1 for records.";
  const h=setup(({silentNavigation:q})=>q.phase==="final"
    ? {...wait,progress:"partial"} : {...answer,answer:wrong});
  h.hear("If you are a patient, press one.");
  h.menu.tick(501);
  await drain();
  h.hear(" If you are a third party,",600);
  h.menu.tick(1100);
  await drain();
  assert.equal(h.menu.tick(1600),"hangup.menu_navigation_complete");
  h.hear(" press two",1700);
  const result=await h.close();
  assert.equal(result.answer,undefined);
  assert.deepEqual(h.call.navigationDiscardedAnswers.map(d=>[d.stage,d.reason,d.answer]),[["complete_pair","unresolved",wrong]]);
  assert.ok(h.events.some(e=>e.evt==="phone_menu.answer_discarded"&&e.reason==="unresolved"));
  assert.doesNotMatch(JSON.stringify(h.events),/Press 1 for records/);
  const {outcome}=menuInspectionOutcome(h.events);
  assert.equal(outcome.status,"failed");
  assert.equal(outcome.reason,"Heard a possible answer, but a later check did not support it.");
});

test("a failed call with confirmed keys no longer says that the route was unverified",()=>{
  const {outcome}=menuInspectionOutcome([{evt:"phone_menu.tone_queued"},{evt:"phone_menu.playback_mark"}]);
  assert.equal(outcome.status,"failed");
  assert.equal(outcome.reason,"Confirmed 1 keypad action(s), but no usable answer was captured.");
});

test("Longmont: no hangup on confirmation error, recovery remains available on disconnect",async()=>{
  const h=setup(async input=>{
    if(input.silentNavigation.phase!=="live")throw Error("unavailable");
    return answer;
  });
  h.hear("La biblioteca se ubica en cuatrocientos nueve");
  h.menu.tick(501);
  h.hear(" Este mensaje se repite.",510);
  await drain();
  h.menu.tick(1100);
  h.hear(" La biblioteca se ubica",1120);
  await drain();
  assert.equal(h.menu.tick(1700),null);
  await drain();
  assert.ok(h.events.some(e=>e.source==="navigation_v2_confirm"&&e.reason==="error"));
  assert.equal(h.menu.tick(2200),null);
  await drain();
  h.hear(" Corrección.",2300);
  assert.equal((await h.close()).answer,undefined);
  assert.deepEqual(h.inputs.map(x=>x.silentNavigation.phase),["live","live","confirm","live","final","reread"]);
  assert.deepEqual(h.digits,[]);
});

test("disconnect aborts the in-call confirmation, with a single independent recovery read",async()=>{
  const pending=Promise.withResolvers();
  const h=setup(({silentNavigation:q})=>{
    if(q.phase==="confirm")return pending.promise;
    if(q.phase==="final")return {...answer,answer:"Final forecast",evidence:q.segments.length};
    return answer;
  });
  h.hear(forecast);
  h.menu.tick(501);
  await drain();
  h.hear(returningMenu,600);
  h.menu.tick(1100);
  h.hear(" Wednesday night",1200);
  await drain();
  assert.equal(h.menu.tick(1700),null);
  assert.equal(h.inputs.at(-1).silentNavigation.phase,"confirm");
  const result=await h.close();
  assert.equal(result.answer,"Final forecast");
  assert.equal(result.recovered,true);
  assert.equal(h.inputs[2].signal.aborted,true);
  assert.equal(h.inputs[3].signal,undefined);
  pending.resolve(choice);
  await drain();
  assert.deepEqual(await h.close(),result);
  assert.deepEqual(h.digits,[]);
  assert.deepEqual(h.inputs.map(x=>x.silentNavigation.phase),["live","live","confirm","final"]);
});

test("replaced sockets cannot receive pending tones",async()=>{
  const p=Promise.withResolvers();
  const h=setup(()=>p.promise);
  h.hear("press two for weather");
  h.menu.tick(501);
  h.provider.getWebSocket=()=>({OPEN:1,readyState:1,send(){assert.fail("new socket");}});
  p.resolve(choice);
  await drain();
  assert.deepEqual(h.digits,[]);
  assert.equal(h.menu.tick(1000),"hangup.menu_inspection_stopped");
  assert.ok(h.events.some(e=>e.evt==="phone_menu.decision_result" && e.reason==="stale"));
});

test("disconnect settles the pending transport even if the write callback is lost",async()=>{
  const h=setup(i=>i.silentNavigation.phase==="final"?{...answer,evidence:2}:choice,{},()=>{});
  h.hear("press two for weather");
  h.menu.tick(501);
  await drain();
  h.hear(forecast,800);
  const saved=await h.close();
  const result=menuInspectionOutcome([...h.events,{evt:"phone_menu.answer",...saved}]);
  assert.equal(result.outcome.successful,false);
  assert.equal(result.outcome.status,"partial");
  assert.equal(result.custom_analysis_data.recorded_answer,answer.answer);
  assert.deepEqual(h.digits,["2"]);
  assert.ok(h.events.some(e=>e.reason==="send_unconfirmed"));
  assert.ok(!h.events.some(e=>e.evt==="phone_menu.tone_queued"));
});

test("unconfirmed playback cannot make a recovered answer a verified navigation",async()=>{
  const h=setup(i=>i.silentNavigation?.phase==="final"?{...answer,evidence:2}:choice);
  h.hear("press two for weather");
  h.menu.tick(501);
  await drain();
  h.hear(forecast,800);
  h.menu.tick(2000);
  assert.equal(h.inputs.length,1);
  const saved=await h.close();
  assert.equal(saved.answer,answer.answer);
  const result=menuInspectionOutcome([...h.events,{evt:"phone_menu.answer",...saved}]);
  assert.equal(result.outcome.status,"partial");
  assert.equal(result.outcome.successful,false);
});

test("integrated replay uses actual Responses bodies, sender, live and post-call paths",async()=>{
  const {run}=await import("../eval/ivr-v2/blind.mjs");
  const trial={goal:objective,stages:[
    {key:"2",speech:[[500,"For desert forecasts press two"]]},
    {speech:[[100,forecast]],duration:2000}
  ]};
  const first=await run(trial,"integrated",[]);
  assert.equal(first.next.store,false);
  assert.equal(JSON.parse(first.next.input[1].content).phase,"live");
  const tape=[{d:choice,ms:1300}];
  const second=await run(trial,"integrated",tape);
  const seen=JSON.parse(second.next.input[1].content);
  assert.equal(seen.tones[0].sentAt,2300);
  assert.equal(seen.tones[0].playedAt,2700);
  assert.equal(seen.tones[0].playedThrough,2);
  tape.push({d:wait,ms:3000});
  const last=await run(trial,"integrated",tape);
  assert.equal(JSON.parse(last.next.input[1].content).phase,"final");
  assert.deepEqual(last.next.text.format.schema.properties.action.enum,["wait"]);
  tape.push({d:{...answer,evidence:2},ms:2200});
  const result=await run(trial,"integrated",tape);
  assert.equal(result.played,"2");
  assert.equal(result.answer,answer.answer);
  assert.equal(result.final,true);
  assert.equal(result.resultAt,6500);
});

test("the actual inspection path preserves all previous V2 results on the same response tapes",async()=>{
  const {readFile}=await import("node:fs/promises");
  const {pilot,holdout,fresh}=await import("../eval/ivr-v2/cases.mjs");
  const {run,scoreTrial}=await import("../eval/ivr-v2/blind.mjs");
  for(const [name,suite] of Object.entries({pilot,holdout,fresh})){
    const {tapes,verdicts}=JSON.parse(await readFile(new URL(
      "../eval/ivr-v2/fixtures/check-"+name+".json",import.meta.url)));
    for(const [i,c] of suite.entries()){
      const id="v2_"+i;
      const before=await run(c,"v2",tapes[id]);
      const after=await run(c,"integrated",tapes[id]);
      assert.equal(after.next,undefined,c.name);
      assert.equal(after.monitors.length,0,c.name);
      assert.deepEqual(after.actions,before.actions,c.name);
      assert.equal(after.played,before.played,c.name);
      assert.equal(after.answer,before.answer,c.name);
      assert.equal(after.reads,before.reads,c.name);
      assert.equal(after.final,before.final,c.name);
      assert.deepEqual(scoreTrial(c,after,verdicts[id]),scoreTrial(c,before,verdicts[id]),c.name);
    }
  }
});

test("finalization is idempotent, preserves whitespace and cannot authorize a key",async()=>{
  const h=setup(()=>choice);
  h.hear("For");
  h.hear(" ",2);
  h.hear("weather press two.",3);
  const [a,b]=await Promise.all([h.close(),h.close()]);
  assert.deepEqual(a,b);
  assert.deepEqual(h.inputs.map(i=>i.silentNavigation.phase),["final","reread"]);
  assert.equal(h.inputs[0].silentNavigation.segments.map(s=>s.text).join(""),"For weather press two.");
  assert.deepEqual(h.digits,[]);
  assert.equal(a.answer,undefined);
});

// The final read of a real practice call missed steps that had been read out in full.
const recordedSteps="Our office is now closed. Patients can request records online at records dot example dot org forward slash patients, by completing an online authorization form.";
const found={asks:"procedure",step:"completing an online authorization form",source:"facts",finished:true,
  answer:"Complete the online authorization form at records.example.org/patients.",evidence:1};
async function reread(reply,{final={...wait,progress:"partial"},...extra}={}){
  const h=setup(({silentNavigation:q})=>q.phase==="reread"?reply:q.phase==="final"?final:wait,
    {readEnding:undefined,...extra});
  h.hear(recordedSteps);
  return {h,result:await h.close(),phases:h.inputs.map(i=>i.silentNavigation.phase)};
}

test("a second look recovers steps the final read missed, and says they are not fully verified",async()=>{
  const {h,result,phases}=await reread(found);
  assert.deepEqual(phases,["final","reread"]);
  assert.equal(result.answer,`${found.answer} The recording said: "${recordedSteps.split(". ")[1]}"`);
  assert.equal(result.verified,false);
  assert.equal(result.recovered,true);
  assert.deepEqual(h.digits,[]);
  const event=h.events.find(e=>e.source==="navigation_v2_reread"&&e.evt==="phone_menu.decision_result");
  assert.equal(event.reason,"reread_answered");
  assert.equal(event.action,"found");
  assert.doesNotMatch(JSON.stringify(h.events),/authorization/);
  const {outcome}=menuInspectionOutcome([{evt:"phone_menu.answer",...result}]);
  assert.equal(outcome.status,"answered_unverified");
});

test("a second look accepts nothing the recording did not say",async()=>{
  for(const change of [{source:"menu"},{source:"referral"},{source:"callback"},{source:"none"},{finished:false},
    {answer:" "},{evidence:0},{evidence:2},{step:""},{step:"mailing a signed letter"},{asks:"fact"},{asks:"fact",step:""}]){
    const {result}=await reread({...found,...change});
    assert.equal(result.answer,undefined,JSON.stringify(change));
  }
  assert.equal((await reread(null)).result.answer,undefined);
  // A final read that failed also gets the second look.
  assert.equal((await reread(found,{final:null})).result.verified,false);
});

test("a second look shows the whole recorded sentence around its quote",async()=>{
  for(const [heard,step,sentence] of [
    ["Our office is closed. Do not send cash. Goodbye.","send cash","Do not send cash."],
    ["Start by emailing a signed form.","mailing a signed form","Start by emailing a signed form."],
    ["Take twenty five tablets. Goodbye.","five tablets","Take twenty five tablets."],
    ["Hello. Pay $20.00 at the desk before 7:00 A.M. on Monday. Goodbye.","PAY  $20","Pay $20.00 at the desk before 7:00 A.M. on Monday."],
    ["Hello. You do not need Dr. Smith's signature to complete the form. Goodbye.","complete the form","You do not need Dr. Smith's signature to complete the form."],
    ["Bring the patient\u2019s form","the patient's form.","Bring the patient\u2019s form"],
    ["您好。请在网站填写申请表后提交。再见。","填写申请表","请在网站填写申请表后提交。"],
    ["您好。请在网站填写申请表后提交。再见。","邮寄申请表"],
    ["Pay 2000 at the desk.","Pay $20.00"],
    ["İstanbul için bilgi. Formu gönderin. Hoşça kalın.","formu gönderin","Formu gönderin."],
    ["Print the form.","..."],
  ]){
    const h=setup(({silentNavigation:q})=>q.phase==="reread"?{...found,step}:{...wait,progress:"partial"});
    h.hear(heard);
    assert.equal((await h.close()).answer,sentence&&`${found.answer} The recording said: "${sentence}"`,step);
  }
});

test("a second look shows the occurrence its evidence cites",async()=>{
  const old="Do not mail the form to the old address.", corrected="Correction: mail the form to the new address.";
  for(const [evidence,sentence] of [[1,old],[2,corrected]]){
    const h=setup(({silentNavigation:q})=>q.phase==="reread"?{...found,step:"mail the form",evidence}:{...wait,progress:"partial"});
    h.hear(old);
    h.hear(" "+corrected,2);
    assert.equal((await h.close()).answer,`${found.answer} The recording said: "${sentence}"`);
  }
});

test("a second look never joins words from before and after a key",async()=>{
  for(const [step,quotes] of [["complete the survey",false],["for other services",true]]){
    const h=setup(({silentNavigation:q})=>q.phase==="live"?choice:q.phase==="reread"?{...found,step}:{...wait,progress:"partial"});
    h.hear("For weather, press two. Complete the");
    h.menu.tick(501);
    await drain();
    assert.deepEqual(h.digits,["2"]);
    h.menu.playback(1,600);
    h.hear(" survey for other services.",700);
    assert.equal((await h.close()).answer,quotes?`${found.answer} The recording said: "Complete the survey for other services."`:undefined,step);
    const {tones,segments}=h.inputs.at(-1).silentNavigation;
    assert.deepEqual(interpretationRequest({phase:"reread",goal:"x",segments,tones}).segments.map(s=>s.text),
      ["For weather, press two. Complete the"," survey for other services."]);
  }
});

test("a second look follows only a final read that found nothing",async()=>{
  const complete={...wait,scene:"recording",progress:"complete",answer:"Use the online form.",evidence:1};
  const answered=await reread(found,{final:complete});
  assert.deepEqual(answered.phases,["final"]);
  assert.equal(answered.result.verified,true);
  // Saved response tapes hold no second look.
  assert.deepEqual((await reread(found,{overlapReads:false})).phases,["final"]);
});

test("a second look reads the whole transcript with its own question",()=>{
  const {input,schema,segments}=interpretationRequest({phase:"reread",goal:{goal:"How to get records",caller_constraints:["No voicemail."]},
    segments:[{id:1,text:"Office closed."},{id:2,text:" Use the"},{id:3,text:" form."}],tones:[]});
  assert.deepEqual(segments,[{id:1,text:"Office closed."},{id:3,text:" Use the form."}]);
  assert.deepEqual(schema.required,["asks","step","source","finished","answer","evidence"]);
  assert.match(input[0].content,/caller_constraints/);
  assert.deepEqual(JSON.parse(input[1].content).caller_constraints,["No voicemail."]);
});

test("a hidden compacted ID cannot authorize a tone or publish an answer",async()=>{
  for(const invented of [choice,answer]){
    const h=setup(input=>decideMenu(input,{
      model:"offline",apiKey:"offline",fetchImpl:async(_,opts)=>{
        const body=JSON.parse(opts.body);
        assert.deepEqual(JSON.parse(body.input[1].content).segments.map(s=>s.id),[2]);
        return {ok:true,json:async()=>({output_text:JSON.stringify(invented)})};
      }
    }));
    h.hear("For weather");
    h.hear(" press two.",100);
    h.menu.tick(501);
    await drain();
    assert.deepEqual(h.digits,[]);
    assert.equal((await h.close()).answer,undefined);
  }
});

test("no transcript means no paid final request",async()=>{
  const h=setup(()=>wait);
  h.menu.audio(300);
  await h.close();
  assert.equal(h.inputs.length,0);
});

test("a send error cannot be retried as another keypad decision",async()=>{
  const h=setup(()=>choice,{},cb=>cb(Error("disconnected")));
  h.hear("For weather press two.");
  h.menu.tick(501);
  await drain();
  h.hear("For local weather press one.",800);
  assert.equal(h.menu.tick(2000),"hangup.menu_inspection_stopped");
  await h.close();
  assert.deepEqual(h.digits,["2"]);
  assert.ok(h.events.some(e=>e.evt==="phone_menu.tone_failed"&&e.reason==="send_failed"));
  assert.equal(h.inputs.length,1);
});

test("controlled Terra trials preserve keypad boundaries and isolate decision variance",async()=>{
  const {readFile}=await import("node:fs/promises");
  const {pilot,holdout,fresh}=await import("../eval/ivr-v2/cases.mjs");
  const {run}=await import("../eval/ivr-v2/blind.mjs");
  const {review}=await import("../eval/ivr-v2/review.mjs");
  const {interpretationRequest}=await import("../src/ivr-v2/interpretation.mjs");
  const fixture=async name=>JSON.parse(await readFile(
    new URL("../eval/ivr-v2/fixtures/integrated-"+name+".json",import.meta.url)));
  const repeats=await fixture("repeats");
  for(const [name,suite] of Object.entries({pilot,holdout,fresh})){
    const {tapes,verdicts}=await fixture(name);
    const {integrated:r}=await review(suite,tapes,verdicts,"integrated");
    assert.equal(r.monitors,0);
    assert.equal(r.pending+r.ungraded+r.wrongKeys+r.falseAnswers+r.failures,0);
    for(const [i,c] of suite.entries()){
      const entries=tapes["integrated_"+i];
      const live=await run(c,"integrated",entries);
      const control=await run(c,"v2",entries);
      assert.deepEqual(live.actions,control.actions,c.name);
      assert.equal(live.answer,control.answer,c.name);
      if(r.rows[i].pass)continue;
      // Preserve the measured misses. Both controllers receive the same request
      // and evidence even though independent model responses vary.
      assert.ok(["partner","quoted greeting"].includes(c.name));
      const prefix=entries.slice(0,c.name==="partner"?2:0);
      const req=(await run(c,"integrated",prefix)).next;
      const expected=interpretationRequest((await run(c,"v2",prefix)).next);
      assert.deepEqual(req.input,expected.input);
      assert.deepEqual(req.text.format.schema,expected.schema);
      const responses=repeats[name];
      assert.equal(responses.filter(row=>row.d.action==="press").length,4);
      for(const row of responses.filter(row=>row.d.action==="press")){
        const next=await run(c,"integrated",[...prefix,row]);
        assert.equal(next.sent,c.name==="partner"?"622":"3");
      }
    }
  }
});

test("a long records menu gets 300 seconds in V2 and other silent navigation keeps 210",async()=>{
  const v2=setup(()=>wait);
  assert.equal(v2.menu.tick(210001),null);
  assert.equal(v2.menu.tick(300000),null);
  assert.equal(v2.menu.tick(300001),"hangup.menu_inspection_timeout");
  const v1=setup(()=>wait,{silentIvrV2:false});
  assert.equal(v1.menu.tick(210000),null);
  assert.equal(v1.menu.tick(210001),"hangup.menu_inspection_timeout");
});

test("V2 reads past 120 requests, warns at 144 and saves the last two of 180 for the end of the call",async()=>{
  const h=setup(()=>wait);
  let now=1;
  for(let i=0;i<200;i++){
    h.hear(" More",now);
    h.menu.tick(now+=501);
    await drain();
  }
  const phases=()=>h.inputs.map(i=>i.silentNavigation.phase);
  assert.equal(h.inputs.length,178);
  assert.ok(phases().every(p=>p==="live"));
  await h.close();
  assert.equal(h.inputs.length,180);
  assert.deepEqual(phases().slice(-2),["final","reread"]);
  const used=evt=>h.events.filter(e=>e.evt===evt).map(e=>e.used);
  assert.deepEqual(used("phone_menu.budget_warning"),[144]);
  assert.deepEqual(used("phone_menu.budget_exhausted"),[180]);
  assert.ok(h.events.filter(e=>e.evt==="phone_menu.request").every(e=>e.limit===180));
});

// Each read waits until the test answers it, on a clock the test controls.
function overlapping(extra={}){
  let now=1;
  const reads=[];
  const h=setup(input=>{
    const reply=Promise.withResolvers();
    reads.push({...input.silentNavigation,signal:input.signal,at:now,...reply});
    input.signal?.addEventListener("abort",()=>reply.reject(input.signal.reason));
    return reply.promise;
  },{clock:()=>now,...extra});
  const at=async(ms,text)=>{
    now=ms;
    if(text)h.hear(text,ms);
    h.menu.tick(ms);
    await drain();
  };
  const answer=async(id,d)=>{
    const read=reads.find(r=>r.id===id);
    d instanceof Error?read.reject(d):read.resolve(d);
    await drain();
  };
  let tones=0;
  const played=()=>h.menu.playback(++tones,now);
  const reasons=()=>h.events.filter(e=>e.evt==="phone_menu.decision_result").map(e=>[e.request,e.reason]);
  // Reach the records menu: press 9, confirmed.
  async function records(){
    await at(1,"For medical records, press 9.");
    await at(600);
    await answer(1,{...choice,key:"9",route:"medical records"});
    assert.deepEqual(h.digits,["9"]);
    assert.ok(played());
  }
  return {...h,reads,at,answer,played,reasons,records};
}
const transfer={...choice,key:"1",route:"MediCopy",transition:"new"};

test("Foot & Ankle: a newer read presses for MediCopy while a slow one is still running",async()=>{
  const h=overlapping();
  await h.records();
  await h.at(2000,"We have partnered with MediCopy.");
  await h.at(2500);
  await h.at(3000," To transfer your call to MediCopy, press 1.");
  await h.at(4000);
  assert.equal(h.reads.length,2,"overlap waits two seconds");
  await h.at(4500);
  assert.equal(h.reads.length,3);
  assert.equal(h.reads[2].segments.at(-1).text," To transfer your call to MediCopy, press 1.");
  await h.at(8000);
  await h.answer(3,{...transfer,offer:3});
  assert.deepEqual(h.digits,["9","1"]);
  assert.equal(h.reads[1].signal.aborted,true);
  assert.deepEqual(h.reasons().sort(([a],[b])=>a-b),[[1,"queued"],[2,"superseded"],[3,"queued"]]);
});

test("an older read can still press while a newer one runs, and words only the newer one saw are read again",async()=>{
  const h=overlapping();
  await h.records();
  await h.at(2000,"To transfer your call to MediCopy, press 1.");
  await h.at(2500);
  await h.at(4500," To return to the prior menu, press 2.");
  await h.at(5000);
  assert.equal(h.reads.length,3);
  await h.answer(2,{...transfer,offer:2});
  assert.deepEqual(h.digits,["9","1"]);
  assert.equal(h.reads[2].signal.aborted,true);
  assert.equal(h.events.some(e=>e.evt==="phone_menu.tone_failed"),false);
  await h.at(5500);
  assert.equal(h.reads.length,3,"no read before playback is confirmed");
  h.played();
  await h.at(6000);
  assert.equal(h.reads.length,4);
  assert.deepEqual(h.reads[3].tones.map(t=>t.key),["9","1"]);
});

test("a slow read cannot press after a newer read of the same menu chose to wait",async()=>{
  const h=overlapping();
  await h.records();
  await h.at(2000,"To transfer, press 1.");
  await h.at(2500);
  await h.at(4500," Correction, transfers are closed.");
  await h.at(5000);
  await h.answer(3,wait);
  await h.answer(2,{...transfer,offer:2});
  assert.deepEqual(h.digits,["9"]);
  assert.deepEqual(h.reasons(),[[1,"queued"],[3,"wait"],[2,"superseded"]]);
});

test("a failed read is retried once without waiting for more words",async()=>{
  const h=overlapping();
  await h.records();
  await h.at(2000,"To transfer, press 1.");
  await h.at(2500);
  await h.answer(2,Error("timed out"));
  await h.at(3000);
  assert.equal(h.reads.length,3);
  assert.equal(h.reads[2].segments.length,2);
  await h.answer(3,Error("timed out"));
  await h.at(3500);
  await h.at(9000);
  assert.equal(h.reads.length,3);
  await h.at(9500," Or press 2.");
  await h.at(10000);
  assert.equal(h.reads.length,4);
});

test("a newer read that fails is retried at once while the older one is still running",async()=>{
  const h=overlapping();
  await h.records();
  await h.at(2000,"We have partnered with MediCopy.");
  await h.at(2500);
  await h.at(4500," To transfer, press 1.");
  await h.at(5000);
  await h.answer(3,Error("timed out"));
  await h.at(5100);
  assert.equal(h.reads.length,4,"no new words and no two-second wait");
  assert.equal(h.reads[1].signal.aborted,false);
  await h.answer(4,Error("timed out"));
  await h.at(8000);
  assert.equal(h.reads.length,4,"one retry only");
  await h.answer(2,{...transfer,offer:3});
  assert.deepEqual(h.digits,["9"],"the older read never heard the offer");
});

test("a failed newer read is replaced at once when words arrived while it ran",async()=>{
  const h=overlapping();
  await h.records();
  await h.at(2000,"We have partnered with MediCopy.");
  await h.at(2500);
  await h.at(4500," To transfer,");
  await h.at(5000);
  await h.at(5100," press 1.");
  await h.answer(3,Error("timed out"));
  await h.at(5600);
  assert.equal(h.reads.length,4,"no two-second wait");
  assert.equal(h.reads[3].segments.at(-1).text," press 1.");
  await h.answer(4,Error("timed out"));
  await h.at(5700);
  assert.equal(h.reads.length,5,"the new words get their own retry");
  await h.answer(5,Error("timed out"));
  await h.at(9000);
  assert.equal(h.reads.length,5);
});

test("a retry of a failed newer read still respects the limit of three",async()=>{
  const h=overlapping();
  await h.records();
  for(let ms=2000;ms<7000;ms+=500)await h.at(ms," Records.");
  assert.equal(h.reads.length,4);
  await h.answer(4,Error("timed out"));
  await h.at(7000);
  assert.equal(h.reads.length,5);
  await h.at(9500," To transfer, press 1.");
  await h.at(12000);
  assert.equal(h.reads.length,5);
});

test("a quiet reread that fails is retried even though its words were assessed before",async()=>{
  const h=overlapping();
  await h.records();
  await h.at(2000,"To transfer, press 1.");
  await h.at(2500);
  await h.answer(2,{...wait,scene:"menu",progress:"missing"});
  await h.at(5000);
  assert.equal(h.reads.length,3,"quiet reread");
  await h.answer(3,Error("timed out"));
  await h.at(5100);
  assert.equal(h.reads.length,4);
  await h.answer(4,{...transfer,offer:2});
  assert.deepEqual(h.digits,["9","1"]);
});

test("an older read is reported as superseded when a newer one hears a person",async()=>{
  const h=overlapping();
  await h.records();
  await h.at(2000,"One moment.");
  await h.at(2500);
  await h.at(4500," Hello, this is Dana.");
  await h.at(5000);
  await h.answer(3,{...wait,scene:"person"});
  assert.deepEqual(h.reasons().find(([id])=>id===2),[2,"superseded"]);
});

test("reads overlap only after a key, at most three at once, and never once an answer is in hand",async()=>{
  const before=overlapping();
  for(let ms=1;ms<9000;ms+=500)await before.at(ms," Welcome.");
  assert.equal(before.reads.length,1);

  const h=overlapping();
  await h.records();
  for(let ms=2000;ms<12000;ms+=500)await h.at(ms," Records.");
  assert.deepEqual(h.reads.slice(1).map(r=>r.at),[2500,4500,6500]);
  await h.answer(2,{...answer,evidence:2});
  for(let ms=12000;ms<16000;ms+=500)await h.at(ms," More.");
  assert.equal(h.reads.length,4);
  await h.answer(3,{...answer,evidence:2});
  await h.answer(4,{...answer,evidence:2});
  await h.at(16500);
  assert.equal(h.reads.at(-1).phase,"confirm");
  await h.at(17000," Still more.");
  await h.at(20000);
  assert.equal(h.reads.length,5);
});

test("a disconnect ends overlapping reads without waiting for them or pressing late",async()=>{
  const h=overlapping();
  await h.records();
  await h.at(2000,"To transfer, press 1.");
  await h.at(2500);
  await h.at(4500," Or press 2.");
  await h.at(5000);
  const closing=h.close();
  await drain();
  assert.ok(h.reads.slice(1,3).every(r=>r.signal.aborted));
  assert.equal(h.reads.at(-1).phase,"final");
  await h.answer(4,{...wait,offer:undefined});
  assert.equal(h.reads.at(-1).phase,"reread");
  await h.answer(5,{source:"menu",finished:true,answer:"",evidence:0});
  assert.equal((await closing).answer,undefined);
  assert.deepEqual(h.digits,["9"]);
});

test("V2 can press twelve keys, enough to finish the records route after two missed offers",async()=>{
  const h=setup(({silentNavigation:q})=>({...choice,key:"1",transition:q.tones.length?"new":"initial",offer:q.segments.length}));
  for(let i=0;i<14;i++){
    h.hear("Menu "+i+", press 1.",i*1000+1);
    h.menu.tick(i*1000+501);
    await drain();
    h.menu.playback(i+1,i*1000+600);
  }
  assert.equal(h.digits.length,12);
});

// Reach the closed records office, then hear the first part of its notice.
async function closedNotice(extra){
  const h=overlapping(extra);
  await h.records();
  await h.at(2000,"You have reached MediCopy. Our office is currently");
  await h.at(2600);
  assert.equal(h.reads.length,2);
  return h;
}
const person={...wait,scene:"person"};

test("Foot & Ankle: one misread of a closed notice keeps listening",async()=>{
  const h=await closedNotice();
  await h.answer(2,person);
  assert.equal(h.menu.tick(2700),null);
  assert.deepEqual(h.reasons().at(-1),[2,"stop_unconfirmed"]);
  assert.equal(h.events.findLast(e=>e.reason==="stop_unconfirmed").scene,"person");
  await h.at(3300," closed for the holiday. Please call back Monday.");
  await h.at(3900);
  assert.equal(h.reads.length,3);
  await h.answer(3,{...wait,scene:"recording"});
  assert.equal(h.menu.tick(4000),null);
  // The suspicion is gone, so a later misread starts over.
  await h.at(5000," Our hours are 8 to 5.");
  await h.at(5600);
  await h.answer(4,person);
  assert.equal(h.menu.tick(5700),null);
});

test("a person or voicemail stops the call once a second read agrees",async()=>{
  for(const [first,second] of [["person","person"],["voicemail","voicemail"],["person","voicemail"]]){
    const h=await closedNotice();
    await h.answer(2,{...wait,scene:first});
    await h.at(3600);
    assert.equal(h.reads.length,2,"waits for quiet");
    await h.at(3700);
    assert.equal(h.reads.length,3,"the same words are read again");
    await h.answer(3,{...wait,scene:second});
    assert.equal(h.menu.tick(4300),"hangup.menu_inspection_stopped");
    assert.deepEqual(h.reasons().at(-1),[3,"stop"]);
  }
});

test("noise without words delays the second look by about five seconds at most",async()=>{
  const h=await closedNotice();
  await h.answer(2,person);
  for(let at=3000;at<=7500;at+=500){h.menu.audio(at);await h.at(at);}
  assert.equal(h.reads.length,2);
  h.menu.audio(8000);
  await h.at(8000);
  assert.equal(h.reads.length,3);
});

test("a second look that fails twice leaves the first one standing",async()=>{
  const h=await closedNotice();
  await h.answer(2,person);
  await h.at(3700);
  await h.answer(3,Error("unavailable"));
  assert.equal(h.menu.tick(4300),null);
  await drain();
  assert.equal(h.reads.length,4);
  await h.answer(4,Error("unavailable"));
  assert.equal(h.menu.tick(4900),"hangup.menu_inspection_stopped");
});

test("two failed looks end the call even when new words arrive between them",async()=>{
  const h=await closedNotice();
  await h.answer(2,person);
  await h.at(3700);
  await h.at(3800," Hello?");
  await h.answer(3,Error("unavailable"));
  await h.at(4400);
  assert.equal(h.reads.length,4);
  assert.equal(h.reads[3].segments.length,h.reads[2].segments.length+1);
  await h.answer(4,Error("unavailable"));
  assert.equal(h.menu.tick(5000),"hangup.menu_inspection_stopped");
});

test("soft sound delays the second look",async()=>{
  const h=await closedNotice();
  await h.answer(2,person);
  h.menu.frame(3600,true);
  h.menu.frame(4000,false);
  await h.at(3800);
  assert.equal(h.reads.length,2);
  await h.at(5300);
  assert.equal(h.reads.length,3);
});

test("a person who answers before any key gets a second look, and a recorded welcome does not end the call",async()=>{
  const h=overlapping();
  await h.at(1,"Hello.");
  await h.at(600);
  await h.answer(1,person);
  await h.at(1600);
  assert.equal(h.reads.length,1);
  await h.at(1800);
  assert.equal(h.reads.length,2,"the same words are read again");
  await h.answer(2,person);
  assert.equal(h.menu.tick(2400),"hangup.menu_inspection_stopped");
  assert.deepEqual(h.reasons().at(-1),[2,"stop"]);
  // The stop names the check that settled it, with that check's own start and length.
  const [check,stop]=h.events.filter(e=>e.evt==="phone_menu.decision_result"&&e.request===2);
  assert.equal(stop.atMs,h.reads[1].at-1);
  assert.deepEqual([stop.atMs,stop.heardChars],[check.atMs,check.heardChars]);
  assert.equal(h.events.filter(e=>e.evt==="phone_menu.human_answered").length,1);
  const w=overlapping();
  await w.at(1,"Hello.");
  await w.at(600);
  await w.answer(1,person);
  await w.at(1700," You have reached the");
  await w.at(2300);
  await w.answer(2,person);
  w.menu.audio(3500);
  assert.equal(w.menu.tick(3600),null,"two reads agree but the welcome is still playing");
  await w.at(3700," weather service.");
  await w.at(4300);
  await w.answer(3,{...wait,scene:"recording"});
  await w.at(9000);
  assert.equal(w.menu.tick(9100),null);
});

test("before any key, two agreeing reads still wait for speech and soft sound to end",async()=>{
  for(const [first,second] of [["person","person"],["voicemail","voicemail"],["person","voicemail"]]){
    const h=overlapping();
    await h.at(1,"Hello.");
    await h.at(600);
    await h.answer(1,{...wait,scene:first});
    await h.at(1000," You have reached");
    await h.at(1600);
    await h.answer(2,{...wait,scene:second});
    assert.deepEqual(h.reasons().at(-1),[2,"opening_"+second]);
    h.menu.audio(2400);
    assert.equal(h.menu.tick(3000),null);
    h.menu.frame(4000,true);
    assert.equal(h.menu.tick(4200),null);
    // Constant background noise does not hold the line open.
    h.menu.frame(6500,true);
    assert.equal(h.menu.tick(6599),null);
    assert.equal(h.menu.tick(6600),"hangup.menu_inspection_stopped");
    assert.equal(h.events.findLast(e=>e.reason==="stop").scene,second);
    assert.equal(h.reads.length,2);
  }
});

test("failed looks before any key also wait for the welcome to end",async()=>{
  const h=overlapping();
  await h.at(1,"Hello.");
  await h.at(600);
  await h.answer(1,{...wait,scene:"voicemail"});
  await h.at(1000," You have reached");
  await h.at(1600);
  await h.answer(2,Error("unavailable"));
  await h.at(2100);
  await h.answer(3,Error("unavailable"));
  h.menu.audio(2500);
  assert.equal(h.menu.tick(4100),null);
  assert.equal(h.menu.tick(4200),"hangup.menu_inspection_stopped");
  assert.equal(h.events.findLast(e=>e.reason==="stop").scene,"voicemail");
  assert.equal(h.reads.length,3);
});

test("a suspicion ends the call and reports why when no request is left for a second look",async()=>{
  for(const scene of ["person","voicemail"]){
    const h=overlapping({clock:undefined});
    let used=0;
    const answered=async d=>{for(;used<h.reads.length;used++)h.reads[used].resolve(d);await drain();};
    let now=1;
    while(h.reads.length<177){h.hear(" More",now);h.menu.tick(now+=501);await answered({...wait,scene:"recording"});}
    h.hear(" Hi, how can I help?",now);
    h.menu.tick(now+=501);
    await answered({...wait,scene});
    const event=()=>h.events.findLast(e=>e.evt==="phone_menu.decision_result");
    assert.equal(h.reads.length,178);
    assert.equal(event().reason,"opening_"+scene);
    assert.equal(h.menu.tick(now+3000),"hangup.menu_inspection_stopped");
    assert.equal(event().reason,"stop");
    assert.equal(event().scene,scene);
    assert.equal(h.reads.length,178);
  }
});

test("each check reports when it started and the last words it had heard, even if it failed or was superseded",async()=>{
  const h=overlapping();
  await h.records();
  const text="For medical records, press 9.";
  const menu=" If you are a patient, press one.", again=" Sorry, we didn't get that.";
  await h.at(2000,menu);
  await h.at(2500);
  await h.at(4500," ");
  await h.at(4600,again.trim());
  await h.at(5100);
  await h.answer(3,wait);
  await h.at(9000," Please try again.");
  await h.at(9500);
  await h.answer(4,Error("timeout"));
  const results=h.events.filter(e=>e.evt==="phone_menu.decision_result");
  assert.doesNotMatch(JSON.stringify(results),/patient|Sorry/,"events carry no recorded words");
  const all=text+menu+again+" Please try again.";
  const out=toOutcome({callSid:"x",direction:"outbound",finalStatus:"completed",events:h.events,transcript:[{role:"user",text:all+" Goodbye."}]});
  const at=out.menu_decisions.map(d=>[d.request,d.reason,d.atMs,d.heardTo]).sort(([a],[b])=>a-b);
  const start=h.reads.map(r=>r.at-1);
  assert.deepEqual(at,[
    [1,"queued",start[0],"For medical records, press 9."],
    [2,"superseded",start[1],"9. If you are a patient, press one."],
    [3,"wait",start[2],"patient, press one. Sorry, we didn't get that."],
    [4,"error",start[3],"Sorry, we didn't get that. Please try again."],
  ]);
  assert.equal(out.menu_decisions.find(d=>d.request===4).heardChars,all.length);
});

test("the last words heard are left out when a length cannot mark a spot in the transcript",()=>{
  const events=[{evt:"phone_menu.decision_result",request:1,mode:"navigate",reason:"wait",atMs:500,heardChars:5}];
  const read=transcript=>toOutcome({callSid:"x",direction:"outbound",finalStatus:"completed",events,transcript}).menu_decisions[0];
  assert.equal(read([{role:"user",text:"Hello there"}]).heardTo,"Hello");
  for(const transcript of [undefined,[],[{role:"user",text:"Hi"}],[{role:"agent",text:"Hello there"}],[{role:"user",text:"Hello"},{role:"user",text:"there"}]]){
    assert.equal(read(transcript).heardTo,undefined);
    assert.equal(read(transcript).atMs,500);
  }
});
