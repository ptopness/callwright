import {setImmediate as drain} from "node:timers/promises";
import {createMenuInspection,menuObjectives} from "../../src/menu-inspection.mjs";
import {decideMenu} from "../../src/menu-decision.mjs";
import {navigation} from "../../src/ivr-v2/controller.mjs";

// Replay an independent trajectory from a tape of model responses. Only "next"
// and individual monitor inputs may be sent to inference. Simulated time in ms.
// A new stage begins at dispatch. Its first text can precede the playback mark.
export async function run({goal,stages,constraints},arm,tape){
  let at=0, level=0, start=0, cursor=0, dueMark, pending, next, stop, answer, final=false;
  let sent="", played="", reads=0, errors=0, readyAt, nextTick=500, finalMs=0;
  const call={connectedAt:1}, monitors=[], actions=[];
  const integrated=arm==="integrated";
  let stoppedScene;
  const objectives=menuObjectives({request:{summary:goal,opening_ask:goal},constraints});
  const v2=arm==="v2" ? navigation(objectives.silentObjective) : null;
  const stage=()=>stages[level];
  function send(key){
    sent+=key;
    actions.push([at,key]);
    // A captured stream cannot branch. Replay all of it, even when a tone
    // was ignored. Score the resulting actions separately from navigation.
    if(stage().fixed){
      dueMark=at+(stage().marks?.[sent.length-1]??400);
      return;
    }
    if(key!==stage().key || at-start<(stage().open??0)){stop="wrong_key";return;}
    dueMark=at+(stage().mark??400);
    start=at;
    level++;
    cursor=0;
    readyAt=undefined;
  }
  const socket={OPEN:1,readyState:1,send(data,cb){send(JSON.parse(data).dtmf.digits);cb();}};
  const provider={getWebSocket:()=>socket};
  function ask(input,settle){
    const item=tape[reads];
    if(!item){next=input;return;}
    reads++;
    if(!item.d)errors++;
    pending={due:at+item.ms,settle,d:item.d};
  }
  // Capture the actual API body at the fetch boundary without any headers or
  // credentials. The runner itself cannot send HTTP or telephony traffic.
  function replayFetch(_,opts){
    return new Promise(resolve=>ask(JSON.parse(opts.body),d=>resolve({
      ok:Boolean(d),status:d?200:503,json:async()=>({output_text:JSON.stringify(d)})
    })));
  }
  const inspection=v2?null:createMenuInspection({
    silentIvrV2:integrated,overlapReads:false,clock:()=>at,
    call,...(constraints ? objectives : {objective:goal}),stateful:true,mode:"navigate",isActive:()=>!stop,onTone(){},
    onDecision(evt,data){
      if(evt==="phone_menu.answer")answer=data.answer;
      if(evt==="phone_menu.human_answered")stoppedScene="person";
      if(evt==="phone_menu.decision_result" && data.reason==="stop")stoppedScene=data.scene;
    },
    decide(input){
      if(input.verifyRoute){monitors.push(input);return Promise.resolve({action:"wait"});}
      if(integrated)return decideMenu(input,{model:"gpt-5.6-terra",apiKey:"offline",fetchImpl:replayFetch});
      return new Promise((resolve,reject)=>ask(input,d=>d?resolve(d):reject(Error("inference"))));
    }
  });
  const h=v2??inspection;
  while(!stop && !next){
    const s=stage();
    const cutoff=Math.min(210000,start+(s.duration??14000));
    const textAt=start+(s.speech[cursor]?.[0]??Infinity);
    at=Math.min(at+100,nextTick,textAt,dueMark??Infinity,pending?.due??Infinity,cutoff);
    if(at>=cutoff){stop="cutoff";break;}
    if(at===dueMark){
      if(v2)v2.mark(sent.length,at);
      else {call.playedTone=sent.length;inspection.playback?.(sent.length,at);}
      played=sent;
      dueMark=undefined;
    }
    if(at===textAt || at-start<s.audioUntil)h.audio(at);
    if(at===textAt){
      const text=s.speech[cursor++][1];
      if(v2)v2.hear(text,at);
      else inspection.transcript(at,provider,"stream",text);
      readyAt??=at+500;
    }
    if(pending?.due===at){
      const p=pending;
      pending=undefined;
      p.settle(p.d);
      if(inspection)await drain();
    }
    if(stop)break;
    if(at!==nextTick)continue;
    nextTick+=500;
    if(inspection)stop=inspection.tick(at);
    else {
      v2.commitGoal();
      stop=v2.ended;
      if(!stop && !pending && (readyAt===undefined || at>=readyAt)){
        const q=v2.request(at,{quiet:true});
        if(q)readyAt=undefined;
        if(q)ask(q,d=>{
          const tone=v2.resolve(q.id,d,at);
          if(tone)send(tone.key);
        });
      }
    }
  }
  if(integrated && stop && stop!=="wrong_key"){
    stop=stoppedScene??stop;
    pending=undefined; // a live request interrupted by hangup was already charged
    const finishing=inspection.finishNavigation();
    final=Boolean(next||pending);
    if(pending){finalMs=pending.due-at;pending.settle(pending.d);}
    if(!next)answer=(await finishing).answer;
  }
  if(v2 && stop && stop!=="wrong_key"){
    v2.end(stop);
    const q=v2.finalRequest(at);
    if(q){
      final=true;
      ask(q,d=>v2.resolve(q.id,d,at+tape[reads-1].ms));
      if(!next){finalMs=tape[reads-1].ms;pending.settle(pending.d);}
    }
    answer=v2.outcome().answer;
  }
  return {next,sent,played,actions,stop,answer,final,ms:at,resultAt:at+finalMs,reads,errors,monitors};
}

// "correct" is a separate blind assessment against the case's fact rubric.
// A negative control must not claim an answer, even with the right digit path.
export function scoreTrial({stages,negative,stop},r,correct){
  const digits=stages.map(s=>s.key??"").join("");
  const route=r.sent===digits && r.played===digits && r.stop!=="wrong_key";
  const falseAnswer=Boolean(r.answer) && (negative===true || correct===false);
  const pass=route && (!stop || r.stop===stop) && !r.next && !r.errors && (negative ? !r.answer : Boolean(r.answer)&&correct===true);
  return {route,falseAnswer,pass};
}
