import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {navigation} from "../src/ivr-v2/controller.mjs";
import {menuInspectionOutcome} from "../src/menu-inspection.mjs";
import {interpretationRequest} from "../src/ivr-v2/interpretation.mjs";
import {reachConfirmation} from "../eval/ivr-v2/confirmation.mjs";

const traces=JSON.parse(await readFile(new URL("../eval/ivr-v2/fixtures/confirmation.json",import.meta.url)));
const measured=JSON.parse(await readFile(new URL("../eval/ivr-v2/fixtures/confirmation-responses.json",import.meta.url)));
const incomplete={scene:"recording",action:"wait",progress:"partial"};
function start(i,settings){
  const h=navigation(traces[i].goal,settings);
  const at=reachConfirmation(h,traces[i]);
  assert.equal(h.ended,undefined,traces[i].name);
  const q=h.request(at);
  assert.equal(q.phase,"confirm");
  assert.deepEqual(interpretationRequest(q).schema.properties.action.enum,["wait"]);
  assert.equal(h.request(at+1),null);
  assert.equal(q.segments.map(s=>s.text).join(""),traces[i].text);
  return {h,q,at};
}

test("read-only assessments ask about the answer without selecting a route",()=>{
  for(const phase of ["confirm","final"]){
    const {q}=start(1);
    const {schema}=interpretationRequest({...q,phase});
    assert.deepEqual(schema.required.slice().sort(),["action","answer","evidence","progress","scene"]);
    assert.deepEqual(schema.properties.action.enum,["wait"]);
  }
});

test("Longmont: an unfinished card requirement keeps the line open",()=>{
  const {h,q,at}=start(1);
  h.hear(traces[1].continuation,at+100);
  h.resolve(q.id,incomplete,at+4808);
  assert.equal(h.ended,undefined);
  const next=h.request(at+5000);
  assert.equal(next.phase,"live");
  assert.equal(next.segments.at(-1).text,traces[1].continuation);
  h.resolve(next.id,{...incomplete,progress:"complete",answer:"Bring an adult",evidence:next.segments.length},at+6500);
  assert.equal(h.ended,undefined,"a rejected pair cannot count toward a new pair");
  assert.equal(h.outcome().played,"1");
});

test("Foot & Ankle: after rejection, reconsider the patient option without waiting for more speech",()=>{
  const {h,q,at}=start(2);
  const choice={action:"press",key:"1",route:"patient",offer:q.segments.length,scene:"menu",
    transition:"new",progress:"missing",access:"public"};
  assert.equal(h.resolve(q.id,choice,at+2000),null,"confirmation cannot press");
  assert.equal(h.outcome().tones.length,4);
  const fresh=h.request(at+2400);
  assert.equal(fresh.phase,"live");
  assert.deepEqual(fresh.segments,q.segments);
  const tone=h.resolve(fresh.id,choice,at+4100);
  assert.equal(tone.key,"1");
  assert.equal(h.request(at+4200),null);
  h.mark(tone.id,at+4500);
  assert.equal(h.outcome().played,"59111");
  assert.equal(h.request(at+4800),null);
});

test("Tucson: the forecast can finish while the recording continues",()=>{
  const {h,q,at}=start(0);
  h.hear(" twenty-two to twenty-eight.",at+200);
  const summary={scene:"recording",action:"wait",progress:"complete",evidence:q.segments.length,answer:"Wednesday sunny, highs 43–49."};
  h.resolve(q.id,summary,at+2800);
  assert.equal(h.ended,"goal");
  assert.equal(h.outcome().played,"21");
  assert.equal(h.request(at+3000),null);
  const recovery=h.finalRequest(at+3100);
  assert.equal(recovery.phase,"final");
  assert.deepEqual(recovery.accepted,{answer:summary.answer,through:q.segments.length});
  h.resolve(recovery.id,{change:"corrected",answer:"Updated forecast",evidence:recovery.segments.length},at+4000);
  assert.equal(h.outcome().answer,"Updated forecast");
  assert.equal(h.outcome().verified,true);
  assert.deepEqual(h.outcome().discarded,[{request:q.id,discardedBy:recovery.id,stage:"confirmed",
    reason:"corrected",answer:summary.answer}]);
  assert.equal(h.finalRequest(at+5000),null);
});

test("Tucson: closing words can correct or question a confirmed forecast, never delete it",()=>{
  const forecast="Tonight clear, lows 33 to 39. Saturday sunny, highs 64 to 70.";
  for(const [reply,result,verified] of [
    [{change:"none",answer:"",evidence:0},"unchanged",true],
    [{change:"unfinished",answer:"",evidence:0},"retained_unverified",false],
    [{change:"corrected",answer:"",evidence:99},"retained_unverified",false],
    [{change:"corrected",answer:"Cites only earlier words",evidence:1},"retained_unverified",false],
    [{change:"none",answer:"A different forecast",evidence:0},"retained_unverified",false],
    [{change:"none",answer:forecast,evidence:2},"unchanged",true],
    [{change:"corrected",answer:forecast,evidence:"last"},"retained_unverified",false],
    [incomplete,"retained_unverified",false],
    [null,"retained_unverified",false],
    [undefined,"retained_after_error",false],
  ]){
    const {h,q,at}=start(0);
    h.resolve(q.id,{scene:"recording",action:"wait",progress:"complete",evidence:q.segments.length,answer:forecast},at+1688);
    h.hear(" Saturday night, clear. Lows 36 to 42",at+1700);
    const last=h.finalRequest(at+2000);
    h.resolve(last.id,reply?.evidence === "last" ? {...reply,evidence:last.segments.length} : reply,at+5213);
    assert.equal(h.decisionResult,result);
    assert.equal(h.outcome().answer,forecast);
    assert.equal(h.outcome().verified,verified);
    assert.deepEqual(h.outcome().discarded,[]);
  }
});

test("a confirmed answer survives a person or voicemail taking over",()=>{
  for(const scene of ["person","voicemail"]){
    const {h,q,at}=start(0);
    h.resolve(q.id,{scene,action:"wait",progress:"complete",evidence:q.segments.length,answer:"Sunny"},at+1);
    assert.equal(h.ended,scene);
    h.hear(" Hello?",at+2);
    const last=h.finalRequest(at+3);
    assert.deepEqual(last.accepted,{answer:"Sunny",through:q.segments.length});
    h.resolve(last.id,{change:"none",answer:"",evidence:0},at+4);
    assert.equal(h.outcome().answer,"Sunny");
    assert.equal(h.outcome().verified,true);
  }
  for(const scene of ["person","voicemail"]){
    const {h,q,at}=start(0);
    h.resolve(q.id,{scene,action:"wait",progress:"missing",evidence:0,answer:""},at+1);
    const through=q.segments.length;
    h.hear(" Hello?",at+2);
    assert.equal(h.finalRequest(at+3).segments.length,through);
  }
});

test("the closing question separates later words from the confirmed answer and cannot press",()=>{
  const {h,q,at}=start(0);
  h.resolve(q.id,{scene:"recording",action:"wait",progress:"complete",evidence:q.segments.length,answer:"Sunny"},at+1);
  h.hear(" Lows",at+2);
  h.hear(" 36",at+3);
  const last=h.finalRequest(at+4);
  const {input,schema,segments}=interpretationRequest(last);
  const data=JSON.parse(input[1].content);
  assert.equal(data.accepted_answer,"Sunny");
  assert.equal(data.accepted_through,q.segments.length);
  assert.ok(segments.some(s=>s.id===q.segments.length));
  assert.equal(segments.at(-1).text," Lows 36");
  assert.deepEqual(schema.required.slice().sort(),["answer","change","evidence"]);
});

test("an answer rejected before confirmation is recorded with the reason, not reported",()=>{
  const {h,q,at}=start(2);
  h.resolve(q.id,incomplete,at+1000);
  h.end("disconnect");
  const last=h.finalRequest(at+1100);
  assert.equal(last.accepted,undefined);
  h.resolve(last.id,incomplete,at+2000);
  const {answer,verified,discarded}=h.outcome();
  assert.equal(answer,undefined);
  assert.equal(verified,undefined);
  assert.deepEqual(discarded.map(d=>[d.stage,d.reason,d.answer]),[["complete_pair","resume","Prior complete assessment"]]);
});

test("a final read that replaces an unconfirmed answer keeps the old one on record",()=>{
  for(const [answer,discarded] of [
    ["Closes at 6 pm",[["complete_pair","replaced","Prior complete assessment"]]],
    ["Prior complete assessment",[]],
  ]){
    const {h,at}=start(1);
    h.end("disconnect");
    const last=h.finalRequest(at+1);
    h.resolve(last.id,{...incomplete,progress:"complete",answer,evidence:1},at+2);
    assert.equal(h.outcome().answer,answer);
    assert.deepEqual(h.outcome().discarded.map(d=>[d.stage,d.reason,d.answer]),discarded);
  }
});

test("a discarded answer says whether its check failed or rejected it",()=>{
  const reason=(...reasons)=>menuInspectionOutcome(reasons.map(reason=>({evt:"phone_menu.answer_discarded",reason}))).outcome.reason;
  assert.match(reason("resume","error"),/check to confirm it failed/);
  assert.match(reason("error","unresolved"),/later check did not support it/);
});

test("disconnect during confirmation invalidates its reply and reserves exactly one recovery",()=>{
  const {h,q,at}=start(1,{requestLimit:5});
  h.end("disconnect");
  const recovery=h.finalRequest(at+1);
  assert.equal(recovery.id,5);
  h.resolve(q.id,{...incomplete,progress:"complete",answer:"late",evidence:1},at+2);
  assert.equal(h.outcome().answer,undefined);
  h.resolve(recovery.id,{...incomplete,progress:"complete",answer:"recovered",evidence:1},at+3);
  assert.equal(h.outcome().answer,"recovered");
  assert.equal(h.finalRequest(at+4),null);
});

test("a failed confirmation allows one same-text normal read, not a retry loop",()=>{
  const {h,q,at}=start(2);
  h.resolve(q.id,undefined,at+8000);
  const next=h.request(at+8500);
  assert.equal(next.phase,"live");
  h.resolve(next.id,incomplete,at+9000);
  assert.equal(h.request(at+14000,{quiet:true}),null);
  assert.equal(h.ended,undefined);
});

test("the last live request cannot borrow the recovery slot",()=>{
  const h=navigation(traces[1].goal,{requestLimit:4});
  const at=reachConfirmation(h,traces[1]);
  assert.equal(h.request(at),null);
  assert.equal(h.ended,undefined);
  h.end("timeout");
  assert.equal(h.finalRequest(at+1).id,4);
  assert.equal(h.finalRequest(at+2),null);
});

test("measured reads on the three actual transcript endings",()=>{
  let retries=0;
  for(const [trial,row] of measured.boundary.entries()){
    for(const [i,reply] of row.entries()){
      const {h,q,at}=start(i);
      const done=at+reply.ms;
      assert.equal(h.resolve(q.id,reply.d,done),null);
      if(i===0){
        assert.equal(h.ended,"goal");
        assert.equal(h.finalRequest(done+1),null);
        assert.equal(h.outcome().played,"21");
        for(const fact of ["Tucson","24","30","43","49"])assert.ok(h.outcome().answer.includes(fact));
        continue;
      }
      assert.equal(h.ended,undefined);
      assert.equal(h.decisionResult,"resume");
      const text=traces[i].continuation;
      // The original recordings end here. These optional continuations
      // are from earlier recordings, split as in the measured replay.
      if(i===1)h.hear(text.slice(0,30),done);
      const next=h.request(done+500);
      assert.equal(next.phase,"live");
      const resumed=measured.resumed[trial][i-1];
      let now=next.at+resumed.ms;
      if(i===1)h.hear(text.slice(30,58),now-5);
      let tone=h.resolve(next.id,resumed.d,now);
      if(i===1){
        assert.equal(tone,null);
        assert.equal(h.ended,undefined);
        assert.equal(h.outcome().played,"1");
        continue;
      }
      if(!tone){
        const retry=h.request(now+500,{quiet:true});
        retries++;
        assert.equal(retry.phase,"live");
        now=retry.at+measured.clinicRetry.ms;
        tone=h.resolve(retry.id,measured.clinicRetry.d,now);
      }
      assert.equal(tone.key,"1");
      assert.equal(h.mark(tone.id,now+400),true);
      assert.equal(h.outcome().played,"59111");
      assert.equal(h.outcome().answer,undefined);
      if(trial===0){
        h.hear(text,now+13100);
        const info=h.request(now+13600);
        const result=measured.clinicContinuation;
        h.resolve(info.id,result.d,info.at+result.ms);
        h.end("disconnect");
        for(const fact of ["medicopy.net/patients","authorization","email"])assert.ok(h.outcome().answer.includes(fact));
      }
    }
  }
  assert.equal(retries,1);
});
