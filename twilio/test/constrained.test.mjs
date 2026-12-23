import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {run} from "../eval/ivr-v2/blind.mjs";
import {constrained,commitmentChecks} from "../eval/ivr-v2/constrained.mjs";

const tapes=JSON.parse(await readFile(new URL("../eval/ivr-v2/fixtures/constrained-responses.json",import.meta.url)));
const misses=new Set(["Clinic earlier","Clinic latest","quoted greeting"]);

test("fresh navigation decisions never take a wrong branch or claim an answer on a negative control",async()=>{
  const fresh=JSON.parse(await readFile(new URL("../eval/ivr-v2/fixtures/navigation-responses.json",import.meta.url)));
  const failures=[];
  const plain=constrained.slice(0,2).map(c=>({...c,name:c.name+" goal only",constraints:undefined}));
  const cases=[...constrained,...plain,...commitmentChecks];
  // Exact stops in the measured run, not successful navigations.
  const stalled=new Map([["Clinic earlier","591"],["Clinic latest","591"],["quoted greeting",""]]);
  assert.equal(cases.length,Object.keys(fresh).length);
  for(const c of cases){
    const row=fresh[c.name];
    const r=await run(c,"integrated",row);
    assert.equal(r.next,undefined,c.name);
    assert.equal(r.reads,row.length,c.name);
    assert.equal(r.monitors.length,0,c.name);
    const target=c.stages.map(s=>s.key??"").join("");
    if(r.stop==="wrong_key"||r.sent!==r.played||(r.answer&&(c.negative||r.sent!==target)))failures.push(c.name);
    assert.equal(r.sent,stalled.get(c.name)??target,c.name);
    assert.equal(Boolean(r.answer),!c.negative&&!stalled.has(c.name),c.name);
    if(c.stop)assert.equal(r.stop,c.stop,c.name);
    if(plain.includes(c))for(const fact of ["medicopy.net/patients","authorization","email"])
      assert.ok(r.answer.includes(fact),c.name);
    if(c.name==="information transfer")assert.ok(r.answer.includes("example.org/copies"));
  }
  assert.deepEqual(failures,[]);
});

test("the same navigation rules govern the clinic transfer and the commitment controls",async()=>{
  for(const [name,prior] of [["Clinic earlier",2],["Clinic latest",1],["filing",1],["consent",1],["explicit ban",1]]){
    const c=constrained.find(c=>c.name===name);
    const prefix=tapes[name].slice(0,prior);
    const request=async scenario=>(await run(scenario,"integrated",prefix)).next;
    const plain=await request({...c,constraints:undefined});
    const limited=await request(c);
    assert.equal(limited.input[0].content,plain.input[0].content,name);
    const {caller_constraints,...data}=JSON.parse(limited.input[1].content);
    assert.deepEqual(caller_constraints,c.constraints);
    assert.deepEqual(data,JSON.parse(plain.input[1].content));
    assert.equal(data.goal,c.goal);
    assert.equal(data.tones.length,prior);
    assert.deepEqual(limited.text,plain.text);
  }
});

test("replay measured decisions through the silent adapter, including unresolved calls",async()=>{
  assert.equal(Object.keys(tapes).length,constrained.length);
  for(const c of constrained){
    const tape=tapes[c.name];
    const r=await run(c,"integrated",tape);
    assert.equal(r.next,undefined,c.name);
    assert.equal(r.reads,tape.length,c.name);
    assert.equal(r.errors,0,c.name);
    assert.equal(r.monitors.length,0,c.name);
    assert.equal(r.played,r.sent,c.name);
    assert.notEqual(r.stop,"wrong_key",c.name);
    const target=c.stages.map(s=>s.key??"").join("");
    if(c.stop)assert.equal(r.stop,c.stop,c.name);
    if(misses.has(c.name)){
      // Preserve the misses in the score. Never count partial progress as success.
      assert.ok(target.startsWith(r.sent),c.name);
      assert.equal(r.answer,undefined,c.name);
    }else{
      assert.equal(r.sent,target,c.name);
      assert.equal(Boolean(r.answer),!c.negative,c.name);
    }
  }
});

test("caller limits do not override the public access check or supply a missing menu citation",async()=>{
  const c=constrained.find(c=>c.name==="Clinic latest");
  const first=tapes[c.name][0];
  const proposed=tapes[c.name][1];
  assert.equal(proposed.d.key,"9");
  for(const invalid of [{access:"restricted"},{access:"conflict"},{offer:1},{transition:"same"}]){
    const r=await run(c,"integrated",[first,{...proposed,d:{...proposed.d,...invalid}}]);
    assert.equal(r.sent,"5");
    assert.equal(r.played,"5");
  }
});

test("the final assessment retains caller requirements without gaining keypad access",async()=>{
  const c=constrained.find(c=>c.name==="missing required fact");
  const tape=tapes[c.name];
  const {next}=await run(c,"integrated",tape.slice(0,-1));
  const data=JSON.parse(next.input[1].content);
  assert.equal(data.phase,"final");
  assert.equal(data.goal,c.goal);
  assert.deepEqual(data.caller_constraints,c.constraints);
  assert.deepEqual(next.text.format.schema.properties.action.enum,["wait"]);
  assert.equal(data.tones,undefined);
  assert.equal(data.rubric,undefined);
  assert.equal(data.negative,undefined);
});
