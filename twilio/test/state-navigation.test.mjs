import { navigationRequest } from "../src/navigation.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { createMenuInspection } from "../src/menu-inspection.mjs";

test("a selector error retry cannot carry an old key into a new audio turn", async () => {
  const retry = Promise.withResolvers();
  let count = 0;
  const h = harness(() => {
    if (++count === 1) throw Error("temporary timeout");
    return retry.promise;
  });
  h.menu.audio(100);
  h.hear(first,100);
  await h.tick(601);
  await h.tick(2500);
  assert.equal(count,2);
  h.menu.audio(2600);
  retry.resolve(choose("2","train times"));
  await new Promise(setImmediate);
  assert.deepEqual(h.frames,[]);
  assert.equal(h.events.at(-1).staleCause,"audio_turn");
});

// Logged request latencies from the five rejected Tucson choices. Pauses and
// transcript boundaries are reconstructed because the log has no word timestamps.
for (const [i, latency] of [4699, 3625, 4887, 4035, 4035].entries()) {
  test(`Tucson location menu sends 1 across a pause (sample ${i+1}, ${latency} ms)`, async () => {
    const options = [
      "For the Tucson metro area, press one",
      " For Sierra Vista and Benson, press two.",
      " For Nogales and Santa Cruz County, press three.",
      " For Sells and Tohono O'odham, press four",
      " For Eloy, Picacho Peak, and South Central Pinal County, press five.",
      " For Mammoth, Oracle, and Southeast Pinal County, press six.",
    ];
    const p = Promise.withResolvers();
    const h = harness(q => q.verifyRoute ? {} : q.afterKeypress ? p.promise : choose("2","desert forecasts"));
    h.hear("For lower elevation and desert forecasts, press two.");
    await h.tick(501);
    h.call.playedTone = 1;
    h.menu.audio(1000);
    h.hear(options.slice(0,i+1).join(""),1000);
    await h.tick(1500);
    h.menu.audio(1900);
    h.hear(options[i+1],2300);
    h.menu.audio(3200);
    if (i !== 4) h.hear(" For",3400);
    await h.tick(1500 + latency);
    p.resolve({...choose("1","Tucson metro area","submenu"),ending:i === 2 ? "fragment" : "options"});
    await new Promise(setImmediate);
    assert.deepEqual(h.frames,["2","1"]);
    await h.tick(4000 + latency);
    assert.equal(h.requests.length,2);
    assert.deepEqual(h.frames,["2","1"]);
  });
}

test("a pause cannot override a changed call state or an ineligible selection",async()=>{
  for (const change of [{state:"restricted"},{mapping:"conflicting"},{ending:"person"},
    {ending:"voicemail"},{ending:"transfer"},{state:"submenu"},{keys:"11"},{}]) {
    const p = Promise.withResolvers();
    const h = harness(()=>p.promise);
    h.hear(first);
    await h.tick(501);
    h.menu.audio(1200);
    h.hear(" More speech",1300);
    if (!Object.keys(change).length) h.call.closed = true;
    p.resolve({...choose("2","train times"),...change});
    await new Promise(setImmediate);
    assert.deepEqual(h.frames,[]);
  }
});

test("a second clipped read that has caught up cannot finalize a cut-off requirement",async()=>{
  const h=harness(()=>({...found("Use the online form"),ending:"fragment"}));
  h.hear("Use the online form at records.example.org");
  await h.tick(501);
  h.hear("/patients, which requires",800);
  await h.tick(1400);
  assert.equal(await h.tick(3500),null);
  assert.equal(h.events.some(e=>e.event==="phone_menu.answer"),false);
});

test("transport replacement reports a stale keypad capability",async()=>{
  const p=Promise.withResolvers();
  const h=harness(()=>p.promise);
  h.hear(first);
  await h.tick(501);
  h.menu.transcript(900,{getWebSocket:()=>h.socket},"replacement"," More options");
  p.resolve(choose("2","trains"));
  await new Promise(setImmediate);
  assert.deepEqual(h.frames,[]);
  assert.equal(h.events.at(-1).staleCause,"transport");
});

test("Tucson and Longmont complete during uninterrupted speech using the later assessment", async () => {
  for (const [opening,more,tail,early,latest] of [
    ["Tucson metro area. Tonight clear, lows twenty four to thirty.", " Wednesday sunny, highs forty three to forty nine.",
      " Wednesday night clear", "Tonight clear, lows 24 to 30", "Clear tonight, 24–30. Sunny Wednesday, 43–49."],
    ["La biblioteca se ubica en 409 en la calle Kinbark. Estamos abiertos de lunes a jueves de las 9 hasta las 8.",
      " Viernes y sábado de las 9 hasta las 5 y domingo de la 1 hasta las 5.",
      " Para obtener una tarjeta", "409 Kinbark, weekdays Mon–Thu 9–8", "409 Kinbark. Mon–Thu 9–8, Fri–Sat 9–5, Sun 1–5."],
  ]) {
    const a = Promise.withResolvers(), b = Promise.withResolvers();
    let n = 0;
    const h = harness(() => ++n === 1 ? a.promise : b.promise);
    h.menu.audio(100);
    h.hear(opening,100);
    await h.tick(600);
    for (let t=650;t<=2600;t+=150) h.menu.audio(t);
    h.hear(more,2600);
    const ending = opening.startsWith("La ") ? "fragment" : "other";
    a.resolve({...found(early), ending});
    await new Promise(setImmediate);
    assert.equal(await h.tick(3200),null);
    assert.equal(h.events.some(e=>e.event==="phone_menu.answer"),false);
    for (let t=3250;t<=5200;t+=150) h.menu.audio(t);
    h.hear(tail,5200);
    b.resolve({...found(latest), ending});
    await new Promise(setImmediate);
    assert.equal(await h.tick(5300),"hangup.menu_navigation_complete");
    assert.deepEqual(h.events.filter(e=>e.event==="phone_menu.answer").map(e=>e.answer),[latest]);
    assert.equal(h.requests.length,2);
    assert.deepEqual(h.frames,[]);
  }
});

test("Tucson completes on two growing forecast assessments despite pauses during both requests", async () => {
  const a = Promise.withResolvers(), b = Promise.withResolvers();
  let count = 0;
  const h = harness(() => ++count === 1 ? a.promise : b.promise);
  h.menu.audio(100);
  h.hear("The forecast for the Tucson metro area, Green Valley, and Marana. Tonight, breezy, clear, much colder. Lows 24 to 30.",100);
  await h.tick(600);
  h.menu.audio(1600);
  h.hear(" Wednesday, sunny. Highs 43 to 49.",2400);
  a.resolve(found("Clear tonight, lows 24–30."));
  await new Promise(setImmediate);
  assert.equal(await h.tick(3000),null);
  assert.equal(h.events.some(e=>e.event==="phone_menu.answer"),false);
  h.menu.audio(3900);
  h.hear(" Wednesday night, clear. Lows 22 to 28.",4200);
  b.resolve(found("Clear tonight, lows 24–30. Sunny Wednesday, highs 43–49."));
  await new Promise(setImmediate);
  assert.equal(await h.tick(4500),"hangup.menu_navigation_complete");
  assert.deepEqual(h.events.filter(e=>e.event==="phone_menu.answer").map(e=>e.answer),
    ["Clear tonight, lows 24–30. Sunny Wednesday, highs 43–49."]);
  assert.equal(h.requests.length,2);
  assert.deepEqual(h.frames,[]);
});

test("a pause between Tucson assessments preserves evidence but never counts as the second read",async()=>{
  const h=harness(()=>found("Wednesday sunny, highs 43–49."));
  h.menu.audio(100);
  h.hear("Wednesday sunny, highs 43 to 49.",100);
  await h.tick(600);
  h.menu.audio(1500);
  assert.equal(await h.tick(3300),null);
  assert.equal(h.requests.length,1);
  h.hear(" Northwest wind around 10 miles per hour.",3500);
  await h.tick(4100);
  assert.equal(await h.tick(4200),"hangup.menu_navigation_complete");
  assert.equal(h.requests.length,2);
});

test("untranscribed speech during the second assessment cannot finalize before a delayed correction",async()=>{
  const p=Promise.withResolvers();
  let count=0;
  const h=harness(()=>++count===2 ? p.promise : found(count===1?"12 euros":"14 euros"));
  h.menu.audio(100);
  h.hear("Admission is 12 euros.",100);
  await h.tick(600);
  h.hear(" Open daily.",700);
  await h.tick(1300);
  h.menu.audio(1500);
  p.resolve(found("12 euros"));
  await new Promise(setImmediate);
  assert.equal(await h.tick(3400),null);
  h.hear(" Correction, admission is 14 euros.",3600);
  await h.tick(4200);
  assert.equal(await h.tick(5500),"hangup.menu_navigation_complete");
  assert.deepEqual(h.events.filter(e=>e.event==="phone_menu.answer").map(e=>e.answer),["14 euros"]);
});

test("unfinished speech cannot finalize a correction until the next assessment",async()=>{
  const h = harness(i => i.transcript.includes("Correction") ?
    {...found("14 euros"), progress:"partial", ending:"fragment"} : found("12 euros"));
  h.hear("The price is 12 euros");
  await h.tick(501);
  h.hear(" Correction, the price is actually",700);
  await h.tick(1300);
  assert.equal(await h.tick(3500),null);
  assert.equal(h.events.some(e=>e.event==="phone_menu.answer"),false);
});

test("streaming evidence resets on uncertainty, failed inference, and classified interruptions",async()=>{
  for (const signal of ["failure","conflict","restriction","partial","transfer","person","voicemail","empty"]) {
    let n=0;
    const h=harness(()=>{
      if (++n!==2) return found("12 euros");
      if (signal==="failure") throw Error("unavailable");
      if (signal==="partial") return {...found("12 euros"),progress:"partial"};
      if (signal==="empty") return found(" ");
      return {...found("12 euros"),ending:signal};
    });
    h.menu.audio(100);
    h.hear("Admission is 12 euros",100);
    await h.tick(600);
    h.menu.audio(1100);
    h.hear(" More details",1100);
    await h.tick(1700);
    h.hear(" Admission is 12 euros",1800);
    await h.tick(2500);
    assert.equal(h.events.some(e=>e.event==="phone_menu.answer"),false,signal);
    assert.deepEqual(h.frames,[]);
  }
});

test("Tucson sends a unique 2 while the next option is clipped and still playing", async () => {
  for (const tail of [" For higher elevation", " For higher elevation and mountain forecasts,"]) {
    const p = Promise.withResolvers();
    const h = harness(i => i.verifyRoute ? {action:"wait"} : p.promise);
    h.menu.audio(100);
    h.hear("For lower elevation and desert forecasts, press two." + tail, 100);
    await h.tick(600);
    for (let t=650; t<=3300; t+=150) h.menu.audio(t);
    h.hear(" press three. For daily climate", 3300);
    p.resolve({...choose("2", "lower elevation and desert forecasts"), ending:"fragment"});
    await new Promise(setImmediate);
    assert.deepEqual(h.frames, ["2"]);
    await h.tick(5500);
    assert.equal(h.requests.length, 1);
    assert.deepEqual(h.frames, ["2"]);
  }
});

test("a unique clipped submenu option can reuse a digit after playback", async () => {
  const p = Promise.withResolvers();
  const h = harness(i => i.verifyRoute ? {} : i.afterKeypress ? p.promise : choose("1","records"));
  h.hear("For records press one");
  await h.tick(501);
  h.call.playedTone = 1;
  h.hear("For patients press one. For", 800);
  await h.tick(1400);
  h.hear(" third parties press two", 1600);
  p.resolve({...choose("1","patients","submenu"),ending:"fragment"});
  await new Promise(setImmediate);
  assert.deepEqual(h.frames, ["1","1"]);
});

test("a fragment never authorizes an ambiguous, restricted or incomplete selection", async () => {
  for (const change of [{state:"restricted"},{state:"submenu"},{mapping:"conditional"},
    {mapping:"conflicting"},{keys:"22"},{keys:"0"},{destination:" "},{progress:"complete"},
    {progress:"partial",answer:"Partial instructions"},{answer:"Unfinished answer"}]) {
    const p = Promise.withResolvers();
    const h = harness(() => p.promise);
    h.hear("For desert forecasts press two. For");
    await h.tick(501);
    h.hear(" mountain forecasts", 900);
    p.resolve({...choose("2","forecasts"),ending:"fragment",...change});
    await new Promise(setImmediate);
    assert.deepEqual(h.frames, [],JSON.stringify(change));
  }
});

test("ineligible Tucson proposals distinguish new audio from a fragment overtaken by text",async()=>{
  for (const cause of ["audio_turn","fragment","ineligible_selection"]) {
    const p=Promise.withResolvers();
    const h=harness(()=>p.promise);
    h.menu.audio(100);
    h.hear("For desert forecasts press two",100);
    await h.tick(600);
    if(cause==="audio_turn") h.menu.audio(1000);
    h.hear(" For higher elevations",1000);
    const d=choose("2","desert forecasts");
    if(cause==="audio_turn") d.state="uncertain";
    if(cause==="fragment") Object.assign(d,{ending:"fragment",mapping:"none"});
    if(cause==="ineligible_selection") d.mapping="conditional";
    p.resolve(d);
    await new Promise(setImmediate);
    assert.equal(h.events.at(-1).reason,"stale");
    assert.equal(h.events.at(-1).staleCause,cause);
    assert.deepEqual(h.frames,[]);
  }
});

test("Tucson sends the first eligible 2 during continuing options without a second selector", async () => {
  const p = Promise.withResolvers();
  const h = harness(i => i.verifyRoute ? {action:"wait"} : p.promise);
  h.menu.audio(100);
  h.hear("For lower elevation and desert forecasts, press two", 100);
  await h.tick(600);
  for (let t = 700; t < 2300; t += 100) {
    h.menu.audio(t);
    if (t === 900) h.hear(" For higher elevation", t);
    if (t === 1800) h.hear(" and mountain forecasts, press three", t);
  }
  p.resolve(choose("2","desert forecasts"));
  await new Promise(setImmediate);
  assert.deepEqual(h.frames, ["2"]);
  await h.tick(2500);
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.frames, ["2"]);
});

test("an eligible submenu key survives continued speech after confirmed playback", async () => {
  const p = Promise.withResolvers();
  const h = harness(i => i.verifyRoute ? {} : i.afterKeypress ? p.promise : choose("5","existing patient"));
  h.hear("For existing patients press five");
  await h.tick(501);
  h.call.playedTone = 1;
  h.hear("For medical records press nine", 800);
  await h.tick(1400);
  h.hear(" To repeat the menu", 1600);
  p.resolve(choose("9","records","submenu"));
  await new Promise(setImmediate);
  assert.deepEqual(h.frames, ["5","9"]);
  assert.equal(h.requests.length, 2);
});

test("continuing text never promotes an ineligible decision or bypasses a closed call", async () => {
  for (const change of [{ending:"fragment",state:"uncertain"}, {state:"restricted"}, {mapping:"conflicting"},
    {ending:"voicemail"}, {ending:"person"}, {state:"transition"}, {keys:"11"}, {keys:"0"}, {}]) {
    const p = Promise.withResolvers();
    const h = harness(() => p.promise);
    h.hear(first);
    await h.tick(501);
    h.hear(" More options", 700);
    if (!Object.keys(change).length) h.call.closed = true;
    p.resolve({...choose("2","train times"), ...change});
    await new Promise(setImmediate);
    assert.deepEqual(h.frames, []);
  }
});

test("a settled fragment waits for a fresh decision before dispatch",async()=>{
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

test("resumed speech blocks quiet completion and the second read uses the transcribed correction",async()=>{
  const h=harness(i=>found(i.transcript.includes("Correction")?"14 euros":"12 euros"));
  h.menu.audio(100);
  h.hear("12 euros",200);
  await h.tick(800);
  h.menu.audio(1450);
  assert.equal(await h.tick(3500),null);
  h.hear(" Correction, 14 euros.",3700);
  await h.tick(4300);
  assert.equal(h.requests.length,2);
  assert.equal(await h.tick(4400),"hangup.menu_navigation_complete");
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

test("a pause alone does not cancel a key and a subsequent classified pickup stops navigation", async () => {
  const p=Promise.withResolvers();
  const h=harness(i=>i.transcript.includes("speaking") ? {ending:"person",progress:"open"} : p.promise);
  h.menu.audio(100);
  h.hear(first,200);
  await h.tick(700);
  h.menu.audio(1200);
  p.resolve(choose("2","train times"));
  await new Promise(setImmediate);
  assert.deepEqual(h.frames,["2"]);
  h.call.playedTone = 1;
  h.hear(" Alex speaking.",1800);
  await h.tick(2400);
  assert.equal(await h.tick(3000),"hangup.menu_inspection_stopped");
});

test("Longmont needs no repeated phrase or second selection during continuous speech", async () => {
  const p = Promise.withResolvers();
  const h = harness(i => i.verifyRoute ? {} : p.promise);
  h.hear("Para información sobre la ubicación y el horario de la biblioteca presione uno");
  await h.tick(501);
  h.hear(" Para información de su cuenta", 800);
  h.hear(" e información general presione cinco", 1500);
  p.resolve(choose("1","location and hours"));
  await new Promise(setImmediate);
  assert.deepEqual(h.frames, ["1"]);
  assert.equal(h.requests.length, 1);
});

const choose = (keys, destination, state = "menu") => ({
  progress:"open", answer:"", keys, destination, state, ending: "options", mapping: "unique",
});
test("a claimed answer overtaken by a greeting still requires the current transcript", async () => {
  const p = Promise.withResolvers();
  const h = harness(i => i.transcript.includes("Pat") ? {...unresolved,ending:"person"} : p.promise);
  h.hear(first);
  await h.tick(501);
  h.hear(" Hi, Pat speaking.", 900);
  p.resolve(found("False answer"));
  await new Promise(setImmediate);
  await h.tick(1501);
  assert.equal(await h.tick(3500), "hangup.menu_inspection_stopped");
  assert.equal(h.events.some(e => e.event === "phone_menu.answer"), false);
  assert.deepEqual(h.frames, []);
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
    isActive: () => !call.closed, onTone() {}, onDecision: (event, data) => events.push({event, ...data}),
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

test("an unclassified greeting during selection can be overtaken by one eligible key", async () => {
  const p = Promise.withResolvers();
  const h = harness(i => i.verifyRoute ? {} : p.promise);
  h.hear(first);
  await h.tick(501);
  h.menu.audio(900);
  h.hear(" Hi, Pat speaking.", 900);
  p.resolve(choose("2","train times"));
  await new Promise(setImmediate);
  await h.tick(1501);
  assert.deepEqual(h.frames, ["2"]);
  assert.equal(h.requests.length,1);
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
