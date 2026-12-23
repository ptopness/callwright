import { setImmediate as drain } from "node:timers/promises";
import { createMenuInspection, menuInspectionOutcome } from "../../src/menu-inspection.mjs";
import { navigationRequest } from "../../src/navigation.mjs";
import { interpretationRequest } from "../../src/ivr-v2/interpretation.mjs";
import { navigation } from "../../src/ivr-v2/controller.mjs";
import { traces } from "./traces.mjs";

// Map a scripted judgment to V1's combined state. Saved responses bypass this.
function legacy(d) {
  const choosing = d.action==="press";
  return {
    state:choosing ? (d.transition==="initial" ? "menu" : "submenu") :
      d.progress==="complete" ? "answer" : "uncertain",
    mapping:choosing ? (d.access==="public" ? "unique" : "conditional") : "none",
    keys:d.key??"", destination:d.route??"", ending:choosing ? "options" : "other",
    answer:d.answer??"", progress:d.progress==="missing" ? "open" : d.progress
  };
}

function baseline(goal) {
  let pending,ended,digits="",monitors=0;
  const inputs=[],payloads=[],log=[],call={connectedAt:1};
  const socket={OPEN:1,readyState:1,send(frame,cb){
    digits+=JSON.parse(frame).dtmf.digits;
    cb();
  }};
  const provider={getWebSocket:()=>socket};
  const h=createMenuInspection({
    call,objective:goal,stateful:true,mode:"navigate",isActive:()=>!ended,
    onTone(){log.push({evt:"phone_menu.tone_queued"});},
    onDecision(evt,data){log.push({evt,...data});},
    decide(input){
      if(input.verifyRoute){monitors++;return Promise.resolve({action:"wait"});}
      inputs.push(input.transcript);
      payloads.push(navigationRequest(input.navigation,goal,input.transcript));
      return new Promise(resolve=>{pending=resolve;});
    }
  });
  return {
    digits:()=>digits,
    async step(at,kind,value,saved){
      if(ended)return;
      switch(kind){
        case "audio": h.audio(at); break;
        case "hear": h.audio(at); h.transcript(at,provider,"stream",value); break;
        case "read": ended=h.tick(at); break;
        case "resolve":
          if(!pending)throw Error("Missing V1 read at "+at);
          pending(saved??legacy(value));
          pending=null;
          await drain();
          ended=h.tick(at);
          break;
        case "mark":
          if(value!==digits.length)throw Error("Wrong V1 route before mark "+value);
          call.playedTone=value;
          log.push({evt:"phone_menu.playback_mark"});
          break;
        case "end": ended=value==="timeout" ? h.tick(at) : value; break;
      }
    },
    result(){
      const result=menuInspectionOutcome([...log,{evt:ended}]);
      return {digits,played:digits.slice(0,call.playedTone??0),ended,inputs,payloads,monitors,finals:0,answered:result.outcome.successful,
        answer:result.custom_analysis_data.recorded_answer};
    }
  };
}

function challenger(goal) {
  const h=navigation(goal),inputs=[],payloads=[];
  let pending,finals=0,nextCheck;
  return {
    digits:()=>h.outcome().tones.map(t=>t.key).join(""),
    step(at,kind,value) {
      if(at>=nextCheck){
        h.commitGoal();
        nextCheck=undefined;
      }
      switch(kind){
        case "audio": h.audio(at); break;
        case "hear": h.hear(value,at); break;
        case "read":
          pending=h.request(at);
          if(!pending)throw Error("Missing V2 read at "+at);
          payloads.push(interpretationRequest(pending));
          inputs.push(pending.segments.map(s=>s.text).join(""));
          break;
        case "resolve":
          h.resolve(pending.id,value,at);
          pending=null;
          nextCheck=(Math.floor(at/500)+1)*500;
          break;
        case "mark": if(!h.mark(value,at))throw Error("Wrong V2 route before mark "+value); break;
        case "end": h.end(value); break;
        case "final": {
          const q=h.finalRequest(at);
          if(q){ payloads.push(interpretationRequest(q)); finals++; h.resolve(q.id,value,at+1000); }
          break;
        }
      }
    },
    result(){
      h.commitGoal();
      const {tones,played,ended,answered,answer}=h.outcome();
      return {digits:tones.map(t=>t.key).join(""),played,ended,inputs,payloads,monitors:0,finals,answered,answer};
    }
  };
}

// Fixture assertions only. No speech matching or expected facts in either controller.
export function score(result,{digits,facts=[]}) {
  const reached = result.digits===digits && result.played===digits;
  const pass = reached && (facts.length ? result.answered &&
    facts.every(fact=>result.answer?.includes(fact)) : !result.answered);
  return {...result,pass:Boolean(pass)};
}

export async function compare(cases=traces) {
  const rows=[];
  for(const {name,goal,events,expected} of cases){
    const v1=baseline(goal),v2=challenger(goal);
    for(const event of events){
      // A scripted continuation only exists for the intended branch.
      if(event[1]==="mark"){
        const prefix=expected.digits.slice(0,event[2]);
        if(v1.digits()!==prefix || v2.digits()!==prefix)
          throw Error(name+": route diverged before playback "+event[2]);
      }
      await v1.step(...event);
      v2.step(...event);
    }
    rows.push({name,expected,v1:score(v1.result(),expected),v2:score(v2.result(),expected)});
  }
  return rows;
}

if(import.meta.main){
  const results=await compare();
  console.table(results.flatMap(({name,v1,v2})=>[v1,v2].map(({digits,ended,inputs,payloads,monitors,finals,answered,pass},i)=>
    ({name,version:i+1,digits,ended,reads:inputs.length,monitors,finals,chars:payloads.reduce((n,q)=>n+JSON.stringify(q.input).length,0),answered,pass}))));
  if(results.some(r=>!r.v2.pass))process.exitCode=1;
}
