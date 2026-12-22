import { navigationRequest } from "../src/navigation.mjs";
import { decideMenu } from "../src/menu-decision.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { createMenuInspection } from "../src/menu-inspection.mjs";

test("only an exact continuation of an already evaluated first-menu loop can finish in flight", async()=>{
  const loop="Para información sobre la ubicación y el horario de la biblioteca presione uno para la sala de computadoras presione tres ";
  for(const change of ["same","correction","turn","short","changed","new"]){
    const p=Promise.withResolvers();
    const h=harness(i=>i.verifyRoute?{}:p.promise);
    const prefix=change==="short"?10:80;
    h.menu.audio(1);
    h.hear(loop+loop.slice(0,prefix));
    await h.tick(501);
    if(change==="turn") h.menu.audio(1000);
    h.hear(change==="changed"?"nueve":change==="new"?" Hi, this is Pat":
      loop.slice(prefix,prefix+25)+(change==="correction"?" Correction":""),1100);
    p.resolve(choose("1","location and hours"));
    await new Promise(setImmediate);
    assert.deepEqual(h.frames,change==="same"?["1"]:[],change);
  }
});

test("refresh changes only reasoning effort on an identical silent selector request", async () => {
  const bodies = [];
  const config = {
    model: "test",
    fetchImpl: async (_, {body}) => {
      bodies.push(JSON.parse(body));
      return {ok:true, json:async()=>({output_text:"{}"})};
    },
  };
  for (const refresh of [false,true]) {
    await decideMenu({mode:"navigate", objective:"Hear departures", transcript:first,
      navigation:{history:[], newest:" For fares press 4.", refresh}}, config);
  }
  assert.equal(bodies[0].reasoning.effort,"low");
  assert.deepEqual(bodies[1],{...bodies[0],reasoning:{effort:"none"}});
});

test("streaming options refresh the proposed digit before the next slow selection could finish", async()=>{
  for (const [menu,key,a,b] of [
    ["For current or prior patients press five","5"," For all non"," patient inquiries press six"],
    ["For desert forecasts press 2","2"," For higher elevations"," press 3"],
    ["Para información sobre la ubicación presione uno","1"," Para información"," de su cuenta presione cinco"],
  ]) {
    const p=Promise.withResolvers();
    const h=harness(i=>i.verifyRoute?{}:i.navigation.refresh?choose(key,"service"):p.promise);
    h.hear(menu);
    await h.tick(501);
    h.hear(a,1000);
    h.hear(b,3150);
    p.resolve(choose(key,"service"));
    await new Promise(setImmediate);
    assert.deepEqual(h.frames,[]);
    await h.tick(3500);
    assert.equal(h.requests[1]?.navigation.refresh,true);
    assert.equal(h.requests[1].navigation.newest,a+b);
    assert.deepEqual(h.frames,[key]);
    await h.tick(5000);
    assert.deepEqual(h.frames,[key]);
  }
});

test("continuing fragments retain the original choice until a complete current read agrees",async()=>{
  const a=Promise.withResolvers(),b=Promise.withResolvers();
  let n=0;
  const h=harness(i=>i.verifyRoute?{}:[a.promise,b.promise,choose("2","train times")][n++]);
  h.hear(first);
  await h.tick(501);
  h.hear(" For dir",1000);
  a.resolve(choose("2","train times"));
  await new Promise(setImmediate);
  await h.tick(3000);
  h.hear("ections press six",3700);
  b.resolve({...unresolved,ending:"fragment"});
  await new Promise(setImmediate);
  assert.deepEqual(h.frames,[]);
  await h.tick(4000);
  assert.equal(h.requests[2]?.navigation.refresh,true);
  assert.equal(h.requests[2].navigation.newest," For directions press six");
  assert.deepEqual(h.frames,["2"]);
});

test("a fast refresh cannot substitute another digit, act on a later correction or cross audio turns", async()=>{
  for(const scenario of ["different","correction","turn"]) {
    const p=Promise.withResolvers(), q=Promise.withResolvers();
    const h=harness(i=>i.verifyRoute?{}:i.transcript.includes("Correction")?{...unresolved,state:"restricted"}:i.navigation.refresh?q.promise:p.promise);
    h.menu.audio(1);
    h.hear(first);
    await h.tick(501);
    h.hear(" For directions press 6",900);
    p.resolve(choose("2","train times"));
    await new Promise(setImmediate);
    await h.tick(1501);
    assert.equal(h.requests[1].navigation.refresh,true);
    if(scenario==="correction") h.hear(" Correction, that costs money",1600);
    if(scenario==="turn") h.menu.audio(1600);
    q.resolve(choose(scenario==="different"?"6":"2","train times"));
    await new Promise(setImmediate);
    assert.deepEqual(h.frames,[]);
    if(scenario==="correction"){
      await h.tick(2100);
      assert.equal(h.requests[2].navigation.newest," For directions press 6 Correction, that costs money");
      assert.deepEqual(h.frames,[]);
    }
  }
});

test("a clipped next menu option can prompt a fresh decision but cannot authorize a tone",async()=>{
  for(const firstResult of [unresolved,choose("3","another option")]){
    let n=0;
    const h=harness(i=>i.verifyRoute?{action:"wait"}:
      ++n===1?{...firstResult,ending:"fragment"}:choose("1","patient"));
    h.hear("For patients press 1.");
    h.hear(" If you are a",200);
    await h.tick(501);
    assert.deepEqual(h.frames,[]);
    await h.tick(2000);
    assert.equal(h.requests.length,2);
    assert.equal(h.requests[1].navigation.newest,undefined);
    assert.deepEqual(h.frames,["1"]);
  }
});

test("quiet cannot reopen an incomplete answer, restriction or competing fragment",async()=>{
  for(const change of [{progress:"partial"},{state:"restricted"},{mapping:"conflicting",keys:"12"},{state:"replay"}]){
    const h=harness(()=>({...unresolved,ending:"fragment",...change}));
    h.hear(first);
    await h.tick(501);
    await h.tick(4000);
    assert.equal(h.requests.length,1);
    assert.deepEqual(h.frames,[]);
  }
});

test("quiet reconsideration reads the whole menu without emphasizing a clipped suffix", async()=>{
  const h = harness(()=>unresolved);
  h.hear("For a copy press one");
  h.hear(" If you are a",200);
  await h.tick(600);
  await h.tick(2200);
  assert.equal(h.requests[0].navigation.newest," If you are a");
  assert.equal(h.requests[1].navigation.newest,undefined);
  assert.equal(h.requests[1].transcript,h.requests[0].transcript);
});

test("an unfinished answer cannot finalize even when progress is incorrectly complete",async()=>{
  const h = harness(()=>({...found("Use records.example.org"),ending:"fragment"}));
  h.hear("Request online at records.example.org");
  await h.tick(600);
  assert.equal(await h.tick(3000),null);
  assert.equal(h.events.some(e=>e.event==="phone_menu.answer"),false);
  assert.deepEqual(h.frames,[]);
});

const unresolved = { progress: "open", answer: "", state: "uncertain", ending: "options", keys: "", mapping: "none", destination: "" };

test("one quiet check on an unchanged active menu can recover a missed choice", async () => {
  for (const recovered of [true, false]) {
    let n = 0;
    const h = harness(i => i.verifyRoute ? {action:"wait"} :
      (++n === 2 && recovered ? choose("2", "train times") : unresolved));
    h.hear("For train times press two");
    await h.tick(501);
    await h.tick(1700);
    assert.equal(n, 1);
    await h.tick(1701);
    assert.equal(n, 2);
    assert.deepEqual(h.requests[1], h.requests[0]);
    await h.tick(5000);
    await h.tick(20000);
    assert.equal(n, 2);
    assert.deepEqual(h.frames, recovered ? ["2"] : []);
    assert.equal(h.events.filter(e => e.event === "phone_menu.decision_requested" && e.source === "navigation_quiet").length, 1);
  }
});

test("a new voice or correction cancels an in-flight quiet choice", async () => {
  for (const audio of [false,true]) {
    const p = Promise.withResolvers();
    let n = 0;
    const h = harness(() => ++n === 1 ? unresolved : p.promise);
    h.hear(first);
    await h.tick(501);
    await h.tick(1800);
    assert.equal(n, 2);
    if (audio) h.menu.audio(1900);
    else h.hear(" Correction, that key is for staff only.",1900);
    p.resolve(choose("2","train times"));
    await new Promise(setImmediate);
    assert.deepEqual(h.frames, []);
    assert.equal(h.events.at(-1).reason,"stale");
  }
});

test("quiet never reopens excluded decisions, API retries or attempted sends", async () => {
  for (const change of [{ending:"transfer"},{ending:"restriction"},{ending:"conflict"},{ending:"person"},
    {ending:"voicemail"},{state:"restricted"},{state:"replay"},{mapping:"conditional"},{mapping:"conflicting"},
    {keys:"23"},{progress:"partial"},{...choose("2","train times")}]){
    const h = harness(() => ({...unresolved,...change}));
    h.hear(first);
    await h.tick(501);
    await h.tick(3000);
    assert.equal(h.requests.length,1);
  }
  for(const failFirst of [true,false]){
    let n=0;
    const h=harness(()=>{
      n++;
      if((n===1)===failFirst) throw Error("temporary error");
      return unresolved;
    });
    h.hear(first);
    for(const at of [501,3000,6000,9000]) await h.tick(at);
    assert.equal(n,2);
  }
});

test("an untranscribed new turn before selection prevents routing on the old menu", async()=>{
  const h=harness(i=>i.transcript.includes("speaking") ? {ending:"person", progress:"open"} : choose("2","train times"));
  h.menu.audio(100);
  h.hear(first,200);
  h.menu.audio(1000);
  await h.tick(1100);
  assert.equal(h.requests.length,0);
  h.hear(" Hello, Sam speaking.",1500);
  await h.tick(2100);
  assert.equal(await h.tick(2300),"hangup.menu_inspection_stopped");
  assert.deepEqual(h.frames,[]);
});

test("a new turn cancels provisional completion even when its transcript is delayed",async()=>{
  const h=harness(i=>found(i.transcript.includes("Correction")?"14 euros":"12 euros"));
  h.menu.audio(100);
  h.hear("12 euros",200);
  await h.tick(800);
  h.menu.audio(1450);
  assert.equal(await h.tick(3500),null);
  h.hear(" Correction, 14 euros.",3700);
  await h.tick(4300);
  assert.equal(await h.tick(5600),"hangup.menu_navigation_complete");
  assert.deepEqual(h.events.filter(e=>e.event==="phone_menu.answer").map(e=>e.answer),["14 euros"]);
});

test("a selector can report competing digits without making either executable", async()=>{
  const {schema}=navigationRequest({history:[]},"Hear departures","For departures press 2. For departure times press 4.");
  assert.equal(schema.properties.keys.enum,undefined);
  const h=harness(()=>choose("24","departures"));
  h.hear("For departures press 2. For departure times press 4.");
  await h.tick(501);
  assert.deepEqual(h.frames,[]);
});

test("speech resuming before transcription invalidates a terminal answer",async()=>{
  const p=Promise.withResolvers();
  const h=harness(i=>i.transcript.includes("Correction") ? found("14 euros") : p.promise);
  h.menu.audio(100);
  h.hear("12 euros. Transferring you.",200);
  await h.tick(700);
  h.menu.audio(1300);
  p.resolve({...found("12 euros"),ending:"transfer"});
  await new Promise(setImmediate);
  assert.equal(await h.tick(1500),null);
  h.hear(" Correction, it costs 14 euros.",1600);
  await h.tick(2100);
  assert.equal(await h.tick(3400),"hangup.menu_navigation_complete");
  assert.deepEqual(h.events.filter(e=>e.event==="phone_menu.answer").map(e=>e.answer),["14 euros"]);
});

test("retry a transient selector failure once after backoff, never retry a tone",async()=>{
  for(const recover of [false,true]){
    let count=0;
    const h=harness(i=>{
      if(i.verifyRoute) return {action:"wait"};
      if(++count===1 || !recover)throw Error("temporary timeout");
      return choose("2","train times");
    });
    h.hear(first);
    await h.tick(501);
    await h.tick(700);
    assert.equal(count,1);
    await h.tick(2500);
    await h.tick(5000);
    assert.equal(count,2);
    assert.deepEqual(h.frames,recover?["2"]:[]);
  }
});

test("an actual mailbox ends the silent call even without the requested answer", async () => {
  const h = harness(() => ({ state:"transition", ending:"voicemail", progress:"open", keys:"" }));
  h.hear("You have reached my voicemail. Leave a message.");
  await h.tick(501);
  assert.equal(await h.tick(1000),"hangup.menu_inspection_stopped");
  assert.deepEqual(h.frames,[]);
});

test("a new voice turn blocks pending keys even before new text arrives", async () => {
  const p=Promise.withResolvers();
  const h=harness(i=>i.transcript.includes("speaking") ? {ending:"person",progress:"open"} : p.promise);
  h.menu.audio(100);
  h.hear(first,200);
  await h.tick(700);
  h.menu.audio(1200);
  p.resolve(choose("2","train times"));
  await new Promise(setImmediate);
  assert.deepEqual(h.frames,[]);
  h.hear(" Alex speaking.",1800);
  await h.tick(2400);
  assert.equal(await h.tick(3000),"hangup.menu_inspection_stopped");
});

test("a delayed selector coalesces continuing menu fragments and acts once on the settled menu",async()=>{
  const p=Promise.withResolvers();
  const h=harness(i=>i.verifyRoute?{action:"wait"}:i.navigation.newest?choose("2","train times"):p.promise);
  h.hear(first);
  await h.tick(501);
  for(let t=600;t<2000;t+=200) h.hear(" More options",t);
  p.resolve(choose("2","train times"));
  await new Promise(setImmediate);
  assert.deepEqual(h.frames,[]);
  await h.tick(2400);
  assert.deepEqual(h.frames,["2"]);
  assert.equal(h.requests.length,2);
});
const choose = (keys, destination, state = "menu") => ({
  progress:"open", answer:"", keys, destination, state, ending: "options", mapping: "unique",
});
test("fast confirmation cannot finalize a claimed answer at pickup",async()=>{
  const p=Promise.withResolvers();
  const h=harness(i=>i.navigation?.refresh?{...found("False answer"),ending:"person"}:
    i.transcript.includes("Pat")?{...unresolved,ending:"person"}:p.promise);
  h.hear(first);
  await h.tick(501);
  h.hear(" Hi, Pat speaking.",900);
  p.resolve(choose("2","train times"));
  await new Promise(setImmediate);
  await h.tick(1501);
  await h.tick(3500);
  assert.equal(h.requests.length,3);
  assert.equal(h.events.some(e=>e.event==="phone_menu.answer"),false);
  assert.deepEqual(h.frames,[]);
});

const first = "For train times press 2. For fares press 4.";
const next = "For weekday departures press 1. For Sunday departures press 2.";
function harness(decide) {
  const frames = [], events = [], requests = [];
  const call = { connectedAt: 1 };
  const socket = { OPEN: 1, readyState: 1, send(data, cb) { frames.push(JSON.parse(data).dtmf.digits); cb(); } };
  const provider = { getWebSocket: () => socket };
  const menu = createMenuInspection({
    call, mode: "navigate", stateful: true, objective: "Hear Sunday departures.",
    isActive: () => true, onTone() {}, onDecision: (event, data) => events.push({event, ...data}),
    decide: async input => { if (!input.verifyRoute) requests.push(input); return decide(input); },
  });
  return { frames, events, requests, call, socket, menu,
    hear: (text, time = 1) => menu.transcript(time, provider, "stream", text),
    async tick(time) { const reason = menu.tick(time); await new Promise(setImmediate); return reason; } };
}

test("a confirmed route can reuse its digit in a new submenu, not before playback", async () => {
  const h = harness(({afterKeypress}) => afterKeypress ? choose("2","Sunday departures","submenu") : choose("2","train times"));
  h.hear(first);
  await h.tick(501);
  assert.deepEqual(h.frames, ["2"]);
  h.hear(next, 600);
  await h.tick(1300);
  assert.equal(h.requests.length, 1);
  h.call.playedTone = 1;
  await h.tick(1800);
  assert.deepEqual(h.frames, ["2","2"]);
  assert.deepEqual(h.requests[1].navigation.history, [{menu:first,keys:"2",destination:"train times"}]);
  h.call.playedTone = 2;
  h.hear(first, 2000);
  await h.tick(2700);
  assert.deepEqual(h.frames, ["2","2"]);
});

test("a new transcript invalidates pending selection and the next decision sees the change", async () => {
  const p = Promise.withResolvers();
  const h = harness(i => i.navigation.newest ? { state:"transition", ending:"person" } : p.promise);
  h.hear(first);
  await h.tick(501);
  h.hear(" Hi, Pat speaking.", 900);
  p.resolve(choose("2","train times"));
  await new Promise(setImmediate);
  await h.tick(1501);
  assert.deepEqual(h.frames, []);
  assert.equal(h.requests[1].navigation.newest, " Hi, Pat speaking.");
  assert.equal(await h.tick(2100), "hangup.menu_inspection_stopped");
});

test("a monitor can neither veto a valid choice nor authorize an ambiguous ending", async () => {
  const p = Promise.withResolvers();
  const h = harness(i => i.verifyRoute ? p.promise : choose("2","train times"));
  h.hear(first);
  await h.tick(501);
  assert.deepEqual(h.frames, ["2"]);
  p.resolve({action:"restricted",keys:""});
  await new Promise(setImmediate);
  assert.equal(h.events.find(e=>e.event==="phone_menu.monitor_result")?.proposal.verifier_action,"restricted");
  const other = harness(i => i.verifyRoute ? {action:"public_information",keys:"2"} : {...choose("2","train times"), ending:"other"});
  other.hear(first);
  await other.tick(501);
  assert.deepEqual(other.frames, []);
});

test("an unapproved digit, error, replay or unrelated mapping cannot send", async () => {
  for(const change of [{keys:"0"},{keys:"123"},{keys:"*"},{state:"replay"},{mapping:"conditional"},
    {mapping:undefined},{ending:"voicemail"},{ending:"transfer"},{destination:""}]){
    const h = harness(() => ({...choose("2","train times"),...change}));
    h.hear(first);
    await h.tick(501);
    assert.deepEqual(h.frames, []);
  }
});

test("transfer to another IVR can reuse a key and stop on the instructions before voicemail", async () => {
  const h = harness(i => {
    if (i.verifyRoute) return { action:"wait" };
    if (!i.afterKeypress) return choose("3","records");
    if (i.transcript.includes("Visit")) return {ending:"voicemail",state:"answer",keys:"",progress:"complete",answer:"Visit records.example.org/forms for the request form."};
    if (i.transcript.includes("Welcome")) {
      assert.equal(i.transcript.startsWith("Welcome"), true);
      return choose("3","online instructions","submenu");
    }
    return {state:"transition",ending:"transfer",keys:""};
  });
  h.hear("For copies of records press 3.");
  await h.tick(501);
  h.call.playedTone=1;
  h.hear("Please hold while we transfer you.",1000);
  await h.tick(1500);
  h.hear("Welcome to records. Press 3 for instructions.",3000);
  await h.tick(3500);
  assert.deepEqual(h.frames,["3","3"]);
  h.call.playedTone=2;
  h.hear("Visit records.example.org",4000);
  h.hear("/forms for the request form. To leave a message press 2.",4200);
  await h.tick(4800);
  assert.equal(await h.tick(5200),null);
  assert.equal(await h.tick(6000),"hangup.menu_navigation_complete");
  assert.deepEqual(h.frames,["3","3"]);
  assert.equal(h.events.find(x=>x.event==="phone_menu.answer").answer,"Visit records.example.org/forms for the request form.");
});

const found = answer => ({ state:"answer", ending:"other", keys:"", progress:"complete", answer });

test("an in-flight price corrected by new speech must be evaluated again", async () => {
  const p = Promise.withResolvers();
  const h = harness(i => i.transcript.includes("Correction") ? found("14 euros") : p.promise);
  h.hear("Adult admission is 12 euros.");
  await h.tick(501);
  h.hear(" Correction, admission is 14 euros.",700);
  p.resolve(found("12 euros"));
  await new Promise(setImmediate);
  assert.equal(await h.tick(1300),null);
  assert.equal(await h.tick(2500),"hangup.menu_navigation_complete");
  assert.deepEqual(h.events.filter(e=>e.event==="phone_menu.answer").map(e=>e.answer),["14 euros"]);
  assert.deepEqual(h.frames,[]);
});

test("a bare domain remains provisional during speech and a corrected URL survives transfer",async()=>{
  const h=harness(i=>i.transcript.includes("/patients") ?
    {...found("records.example.org/patients requires email"),state:"transition",ending:"transfer"} :
    found("records.example.org"));
  h.hear("Request records online at records.example.org");
  await h.tick(501);
  h.menu.audio(1900);
  assert.equal(await h.tick(2100),null);
  h.hear("/patients. Email is required. Transferring you now.",2200);
  await h.tick(2800);
  assert.equal(await h.tick(3100),null);
  assert.equal(await h.tick(4000),"hangup.menu_navigation_complete");
  assert.deepEqual(h.events.filter(e=>e.event==="phone_menu.answer").map(e=>e.answer),["records.example.org/patients requires email"]);
  assert.equal(h.requests.length,2);
});

test("goal assessment shares the navigation request",()=>{
  const {schema}=navigationRequest({history:[]},"Get hours","For hours press 3");
  assert.ok(schema.required.includes("progress") && schema.required.includes("answer"));
});

test("a terminal answer waits for unfinished speech and a delayed correction", async () => {
  for (const ending of ["transfer", "voicemail", "person"]) {
    const h = harness(i => ({...found(i.transcript.includes("Correction") ? "14 euros" : "12 euros"), ending}));
    h.menu.audio(1000);
    h.hear("12 euros. Please hold.",1000);
    await h.tick(1500);
    for (const time of [1550, 2100, 2650, 3200]) h.menu.audio(time);
    assert.equal(await h.tick(3500),null);
    assert.equal(h.events.some(e=>e.event==="phone_menu.answer"),false);
    h.hear(" Correction, the price is 14 euros.",3600);
    await h.tick(4200);
    assert.equal(await h.tick(5300),"hangup.menu_navigation_complete");
    assert.deepEqual(h.events.filter(e=>e.event==="phone_menu.answer").map(e=>e.answer),["14 euros"]);
    assert.equal(h.requests.length,2);
  }
});

test("closing the transport during inference prevents delivery", async () => {
  const p = Promise.withResolvers();
  const h = harness(() => p.promise);
  h.hear(first);
  await h.tick(501);
  h.socket.readyState = 3;
  p.resolve(choose("2","train times"));
  await new Promise(setImmediate);
  assert.deepEqual(h.frames,[]);
  assert.equal(h.events.at(-1).reason,"socket_unavailable");
});
