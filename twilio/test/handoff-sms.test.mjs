import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHandoffSms, handoffSmsBody, introducedAs, ownerAlert } from "../src/handoff-sms.mjs";
import { applySmsConsent, countSegments } from "../src/outbound-sms.mjs";
import { createHandoffController } from "../src/handoff-controller.mjs";
import { screenedHandoffDetails } from "../src/inbound.mjs";

process.env.CALLWRIGHT_SMS_PROGRAM_NAME = "Example Personal Assistant";
const owner = "+12025550111", from = "+12025550112", callerId = "+12025550113";
const config = {handoffSms:true, outboundSms:true, handoffTarget:owner, twilio:{callerIdOptions:[from]}, smsFrom:from};

test("initiated rescues a lost dial response without a previous caller's business", async () => {
  const events=[];
  const controller=createHandoffController({ enabled:true,ownerNumber:owner,fromNumber:from,onOwnerDial:e=>events.push(e),
    telephony:{async dial(){throw Error("timeout");}, async hangup(sid){events.push(sid);}} });
  const {attempt_id}=controller.begin({callSid:"CAone",direction:"inbound",callerId,callback:{businessName:"Wrong"}},
    {source:"screened_caller",screening:{name:"Sam"}});
  await tick();
  for(let i=0;i<2;i++)controller.onOwnerStatus({CallSid:"CA"+"1".repeat(32),CallStatus:"initiated",To:owner},attempt_id);
  assert.equal(events.length,1);
  assert.equal(events[0].organization,undefined);
  controller.onCallerLeaving();
  await tick();
  assert.equal(events[1],"CA"+"1".repeat(32));
});

test("retain required footer and prioritize caller and reason",()=>{
  const event={source:"screened_caller",callerId,label:"D’Arcy",organization:"Conférence internationale",reason:"reply stop for opt out"};
  const body=handoffSmsBody(event);
  assert.match(body,/D'Arcy.*reply stop for opt out.*Reply STOP to opt out\.$/);
  assert.equal(countSegments(body),1);
  assert.match(handoffSmsBody({...event,label:"Łukasz",reason:"about an appointment"}),/about an appointment/);
});

test("company must be contiguous in one turn",()=>{
  const result=screenedHandoffDetails([{role:"user",text:"Sam from Harbor"},{role:"user",text:"Repairs. May I speak to Alex?"}],
    {caller_name:"Sam",reason:"Repairs",organization:"Harbor Repairs",request_quote:"May I speak to Alex?"});
  assert.equal(result.organization,undefined);
  const across=screenedHandoffDetails([{role:"user",text:"Sam about test"},{role:"user",text:"results. May I speak to Alex?"}],
    {caller_name:"Sam",reason:"test results",request_quote:"May I speak to Alex?"});
  assert.equal(across.reason,"test results");
  assert.equal(across.omitSmsReason,true);
});
function setup(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "cw-ring-"));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const events = [], messages = [];
  const file = path.join(dir,"consent.json");
  const options = {
    client: () => ({messages:{async create(message){messages.push(message); return {sid:"mock"};}}}),
    log: (...event) => events.push(event),
  };
  return {file,events,messages,options,notify:createHandoffSms({...config,smsConsentFile:file},options)};
}

test("owner SMS requires both switches and cannot target caller or bypass STOP", async t => {
  const {notify,file,events,messages,options}=setup(t);
  for(const disabled of [{handoffSms:false},{outboundSms:false},{handoffTarget:from},{handoffTarget:""}]){
    assert.equal(createHandoffSms({...config,...disabled}, options), undefined);
  }
  notify({to:callerId,callerId,source:"saved_rule"});
  applySmsConsent(owner,{kind:"stop",word:"STOP"},{file});
  notify({to:owner,callerId,source:"saved_rule"});
  await tick();
  assert.deepEqual(messages,[]);
  assert.deepEqual(events,[["handoff.sms",{status:"opted_out"}]]);
});

test("expected callbacks show only masked caller ID and known business", async t => {
  const {notify,events,messages}=setup(t);
  const controller=createHandoffController({
    enabled:true,ownerNumber:owner,fromNumber:from,onOwnerDial:notify,
    telephony:{async dial(){return "CA"+"2".repeat(32);}},
  });
  const call={callSid:"CAone",direction:"inbound",callerId,callback:{businessName:"Harbor"},
    handoffRule:{label:"Private test results",evidence:"Private data"}};
  const {attempt_id}=controller.begin(call,{source:"callback_rule"});
  controller.begin(call,{source:"callback_rule"});
  await tick();await tick();
  assert.equal(messages.length,0);
  controller.onOwnerStatus({CallSid:"CA"+"2".repeat(32),CallStatus:"initiated",To:owner},attempt_id);
  await tick();await tick();
  assert.equal(messages.length,1);
  assert.equal(messages[0].to,owner);
  assert.match(messages[0].body,/Expected callback.*0113.*Harbor/);
  assert.doesNotMatch(messages[0].body,/Private|1202555/);
  assert.equal(countSegments(messages[0].body),1);
  assert.doesNotMatch(JSON.stringify(events),/Harbor|0113/);
});

test("hybrid handoff never includes job details and a rejected dial does not notify", async () => {
  for(const accepted of [true,false]){
    const events=[];
    const controller=createHandoffController({
      enabled:true,ownerNumber:owner,fromNumber:from,onOwnerDial:event=>events.push(event),
      telephony:{async dial(){if(!accepted)throw Error("failed"); return "CA"+"3".repeat(32);}},
    });
    const {attempt_id}=controller.begin({callSid:"CAhybrid",direction:"outbound",hybrid:true,
      job:{business_name:"Harbor",objective:"private"},handoffRule:{evidence:"private"}},{source:"hybrid"});
    await tick();
    assert.equal(events.length,0);
    if(accepted)controller.onOwnerStatus({CallSid:"CA"+"3".repeat(32),CallStatus:"initiated",To:owner},attempt_id);
    assert.equal(events.length,accepted?1:0);
    if(accepted) assert.equal(events[0].organization,"Harbor");
    assert.doesNotMatch(JSON.stringify(events),/private/);
  }
});

test("an ungrounded organization is omitted without affecting screening", () => {
  const screening=screenedHandoffDetails([{role:"user",text:"Sam. May I speak to Alex? About repairs."}],
    {caller_name:"Sam",request_quote:"May I speak to Alex?",reason:"repairs",organization:"Not said"});
  assert.deepEqual(screening,{name:"Sam",reason:"repairs"});
});

test("only screened callers can include short safe reasons", () => {
  const call={to:owner,callerId,source:"screened_caller",label:"Sam"};
  const reason="about a work submission";
  assert.match(handoffSmsBody({...call,reason}),/Sam.*about a work submission/);
  for(const variant of [{source:"agent",reason},{reason:"visit example.com"},{reason:"code 1234"},
      {reason:"about a work submission with a description way beyond the limit"}]){
    const body=handoffSmsBody({...call,...variant});
    assert.match(body,/Sam/);
    assert.doesNotMatch(body,/submission|visit|code/);
  }
  assert.equal(createHandoffSms({...config,twilio:{}},{}),undefined);
});

test("a person's introduction is read only from how they introduced themselves", () => {
  const hotel="Grand Hyatt San Francisco";
  for(const [greeting,expected] of [
    ["Good afternoon, this is Front Desk, how can I help","Front Desk"],
    ["Thank you for calling Grand Hyatt, this is Maria. How may I help you?","Maria"],
    ["This is Maria How can I help","Maria"],
    ["Front desk, Maria speaking","Maria"],
    ["My name is Dr. Ana O’Neil, how can I help?","Dr Ana O’Neil"],
    ["This is Grand Hyatt, this is José","José"],
    ["This is Grand Hyatt, how can I help?",""],
    ["Front desk, good afternoon",""],
    ["I'm sorry, this is a recorded line",""],
    ["This is she",""],
    ["This is Iñaki, how can I help?","Iñaki"],
    ["This is Hiếu, how can I help?","Hiếu"],
    ["This is May, how can I help?","May"],
    ["May speaking","May"],
    ["This is Maria May I help you?","Maria"],
    ["This is Maria I'm the manager","Maria"],
    [undefined,""],
  ]) assert.equal(introducedAs(greeting,hotel),expected,String(greeting));
});

test("a person can share the business's name", () => {
  assert.equal(introducedAs("My name is Joe, how can I help?","Joe's Pizza"),"Joe");
  assert.equal(introducedAs("Joe speaking","Joe's Pizza"),"Joe");
  assert.equal(introducedAs("This is Joe's Pizza","Joe's Pizza"),"");
});

test("outgoing alerts name the person and the full business", () => {
  const body=(business_name,reachedPerson)=>handoffSmsBody(ownerAlert({to:owner,source:"hybrid",
    call:{hybrid:true,reachedPerson,job:{business_name,objective:"private"}}}));
  assert.match(body("Grand Hyatt San Francisco","Maria"),/Reached a person - Maria at Grand Hyatt San Francisco\. Reply STOP/);
  assert.match(body("Grand Hyatt San Francisco",""),/Reached a person - Grand Hyatt San Francisco\./);
  assert.match(body("Hilton San Francisco Union Square","Front Desk"),/Front Desk at Hilton San Francisco Union Square\./);
  // Ł forces the 70-character limit. Keep the business when both names don't fit.
  assert.match(body("Hotel","Łukasz"),/Reached a person - Hotel\./);
  assert.match(body("InterContinental San Francisco Hotel and Conference Center","Alexandra Catherine Montgomery"),
    /Reached a person - InterContinental San Francisco Hotel and Conference Center\./);
  assert.match(body("Smith & Sons, Inc.",""),/- Smith & Sons Inc\./);
  assert.doesNotMatch(body("Visit example.com",""),/example\.com/);
  assert.equal(countSegments(body("Hilton San Francisco Union Square","Maria")),1);
});
