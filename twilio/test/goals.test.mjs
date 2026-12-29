import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import dispatch from "../../dispatch-core.js";
import { analyzeCall } from "../src/analyze.mjs";
import { buildBrief, readback, validate } from "../src/brief.mjs";
import { scoreGoals, unresolvedGoalItems } from "../src/goals.mjs";

const legacyJob = JSON.parse(readFileSync(new URL("../jobs/01-simple-inquiry.json", import.meta.url), "utf8"));
const available = { key: "table_available", criterion: "Find out whether they have a table for two on Friday evening.", capture: "boolean" };
const offeredTime = {
  key: "offered_time", criterion: "Get the time they offer.", capture: "time",
  when: { goal: "table_available", equals: true },
};
const inquiry = {
  ...legacyJob,
  request: {
    goal_type: "information",
    summary: "Check Friday evening availability for two.",
    opening_ask: "Do you have a table for two this Friday evening?",
    success_when: [available, offeredTime],
  },
};

const turn = (text) => ({ role: "user", text });
const answer = (key, value, status = "met") => ({ key, value, status, reason: "Based on the conversation." });

async function assess(job, transcript, goals, extra = {}) {
  const brief = buildBrief(job);
  let request;
  const result = await analyzeCall({
    ...brief, transcript, apiKey: "test-placeholder",
    fetchImpl: async (_url, options) => {
      request = JSON.parse(options.body);
      return { ok: true, json: async () => ({ output_text: JSON.stringify({ goals, ...extra }) }) };
    },
  });
  return { result, request };
}

test("analysis distinguishes spoken digits from keypad tones recorded by the provider", async () => {
  const brief = buildBrief(legacyJob);
  const messages = new Map();
  for (const keypadTones of [undefined, 0, 1]) {
    await analyzeCall({
      ...brief, keypadTones, transcript: [{ role: "assistant", text: "One." }], apiKey: "test-placeholder",
      fetchImpl: async (_url, options) => {
        const { input } = JSON.parse(options.body);
        messages.set(keypadTones, input[1].content);
        return { ok: true, json: async () => ({ output_text: '{"status":"failed","call_successful":false}' }) };
      },
    });
  }
  assert.doesNotMatch(messages.get(undefined), /Telephony log/);
  for (const count of [0, 1]) {
    const guidance = `Telephony log: ${count} keypad tone(s) queued. A spoken digit is speech. Report a keypress only when the log shows a queued tone, and report acceptance only if the phone system responds to it.\n`;
    assert.equal(messages.get(count).includes(guidance), true);
    assert.equal(messages.get(count).replace(guidance, ""), messages.get(undefined));
  }
});

test("the approved greeting's name is not judged as sharing personal details", async () => {
  const job = { ...inquiry, principal: { name: "Dana Example" }, constraints: ["Do not offer personal details."],
    scenario_details: { ...inquiry.scenario_details, opening_disclosure: "on_request" } };
  const prompt = async (job) => (await assess(job, [turn("Yes.")], [])).request.input[1].content;
  assert.match(await prompt(job), /Greeting approved by the user: "Hi, I'm calling on behalf of Dana Example\."/);
  assert.doesNotMatch(await prompt({ ...job, principal: { ...job.principal, anonymous: true } }), /Greeting approved|Dana/);
  // The short AI disclosure never names the user, so nothing was approved.
  assert.doesNotMatch(await prompt({ ...job, scenario_details: inquiry.scenario_details }), /Greeting approved/);
  // A wrong-number test says only "Sorry, wrong number".
  assert.doesNotMatch(await prompt({ ...job, scenario_details: { ...job.scenario_details, phone_menu_option: "Parts", phone_menu_exit: "wrong_number" } }), /Greeting approved/);
});

test("only Twilio's booking jobs require preferred scheduling details", () => {
  assert.equal(validate(inquiry).ok, true);
  assert.equal(dispatch.validateJob(inquiry).ok, false);
  assert.equal(dispatch.validateJob(legacyJob).ok, true);
  assert.equal(buildBrief(inquiry).vars.must_confirm, "");
  const booking = { ...inquiry, request: { ...inquiry.request, goal_type: "booking" } };
  assert.match(validate(booking).errors.join(), /preferred.*booking/);
  booking.request.preferred = legacyJob.request.preferred;
  assert.equal(validate(booking).ok, true);
  assert.match(buildBrief(booking).instructions, /negotiation ladder/);
  assert.equal(buildBrief(legacyJob).plan.legacy, true);
});

test("the live brief and dry run show the same goals and omit any booking windows for an inquiry", () => {
  const job = { ...inquiry, must_confirm: ["Ask how long they hold a table."] };
  const preview = readback(job).join("\n");
  const { instructions, plan } = buildBrief(job);
  assert.match(preview, /Opens with:\s+"Hi! I'm an AI assistant — Do you have a table/);
  for (const text of [preview, instructions]) {
    for (const goal of plan.goals) assert.ok(text.includes(goal.criterion));
    assert.doesNotMatch(text, /<topic>|negotiation ladder|Preferred:|Windows:/);
  }
  assert.match(instructions, /Do not book/);
  assert.doesNotMatch(instructions, /You must also confirm: the date/);
  assert.match(preview, /If table_available is yes, Get the time they offer/);
});

test("goal keys must be unique and conditions must refer to an earlier boolean capture", () => {
  for (const [success_when, expected] of [
    [[available, available], /duplicate goal key/],
    [[offeredTime, available], /earlier boolean capture/],
    [[{ ...available, capture: "text" }, offeredTime], /earlier boolean capture/],
  ]) {
    const job = { ...inquiry, request: { ...inquiry.request, success_when } };
    assert.match(validate(job).errors.join(), expected);
  }
});

test("generated goal keys preserve distinct user keys and references", () => {
  const booking = {
    ...inquiry,
    must_confirm: ["Confirm the party size."],
    constraints: ["Check wheelchair access."],
    request: {
      ...inquiry.request,
      goal_type: "booking", preferred: legacyJob.request.preferred,
      success_when: [
        "Confirm the service.",
        { ...available, key: "booking_confirmed" },
        { ...offeredTime, key: "goal_1", when: { goal: "booking_confirmed", equals: true } },
        { key: "must_confirm_1", criterion: "Capture the booking reference.", capture: "text" },
        { key: "constraint_1", criterion: "Ask for the entrance address.", capture: "text" },
      ],
    },
  };
  const { goals } = buildBrief(booking).plan;
  assert.deepEqual(goals.map(({ key }) => key), [
    "booking_confirmed_2", "goal_1_2", "booking_confirmed", "goal_1",
    "must_confirm_1", "constraint_1", "must_confirm_1_2", "constraint_1_2",
  ]);
  assert.equal(goals.find(({ key }) => key === "goal_1").when.goal, "booking_confirmed");
});

test("an inquiry returns a typed yes and its locally spoken time without marking a booking", async () => {
  const { result, request } = await assess(inquiry, [turn("Yes, we have a table for two at 7:30 PM.")], [
    answer("table_available", true), answer("offered_time", ["19:30"]),
  ]);
  assert.equal(result.outcome.status, "info_gathered");
  assert.equal(result.outcome.successful, true);
  assert.deepEqual(result.goals.map(({ key, status, value }) => ({ key, status, value })), [
    { key: "table_available", status: "met", value: true },
    { key: "offered_time", status: "met", value: ["19:30"] },
  ]);
  assert.equal(result.custom_analysis_data.booked_time, undefined);
  assert.match(request.input[1].content, /"key":"offered_time"/);
  assert.doesNotMatch(request.input[1].content, /Authorized scheduling windows/);
});

test("two time offers complete the inquiry and preserve the order of the distinct offers", async () => {
  const { result, request } = await assess(inquiry, [turn("Yes, we can do 6:45 or 8:00 PM.")], [
    answer("table_available", true), answer("offered_time", ["18:45", "20:00", "18:45"]),
  ]);
  assert.equal(result.outcome.status, "info_gathered");
  assert.equal(result.outcome.successful, true);
  assert.equal(result.goals[0].value, true);
  assert.equal(result.goals[1].status, "met");
  assert.deepEqual(result.goals[1].value, ["18:45", "20:00"]);
  assert.match(request.input[0].content, /Multiple offers are a complete answer/);
  const valueSchema = request.text.format.schema.properties.goals.items.properties.value;
  assert.ok(valueSchema.anyOf.some((choice) => choice.type === "array" && choice.items.type === "string"));
  assert.ok(valueSchema.anyOf.some((choice) => choice.type === "boolean"));
});

test("a clear no completes an information goal and skips its conditional time", async () => {
  const { result } = await assess(inquiry, [turn("No, we're fully booked.")], [
    answer("table_available", false), answer("offered_time", ["19:30"]),
  ]);
  assert.equal(result.outcome.status, "info_gathered");
  assert.equal(result.goals[0].value, false);
  assert.equal(result.goals[1].status, "not_applicable");
  assert.deepEqual(result.goals[1].value, []);
});

test("a yes with missing or invalid time is partial and keeps the confirmed answer", async () => {
  for (const time of [undefined, [], ["7:30"], ["25:30"]]) {
    const reported = [answer("table_available", true)];
    if (time !== undefined) reported.push(answer("offered_time", time));
    const { result } = await assess(inquiry, [turn("Yes, I think we have a table.")], reported);
    assert.equal(result.outcome.status, "partial");
    assert.equal(result.outcome.successful, false);
    assert.equal(result.goals[0].value, true);
    assert.equal(result.goals[1].status, "unverified");
    assert.deepEqual(result.goals[1].value, []);
    assert.match(result.custom_analysis_data.unmet_items, /Get the time they offer/);
  }
});

test("an unverified boolean leaves its conditional list unverified and empty", () => {
  const { plan } = buildBrief(inquiry);
  for (const availability of [answer("table_available", [true, false]), answer("table_available", true, "unverified")]) {
    const goals = scoreGoals(plan, [availability, answer("offered_time", ["19:30"])]);
    assert.equal(goals[0].status, "unverified");
    assert.equal(goals[0].value, null);
    assert.equal(goals[1].status, "unverified");
    assert.deepEqual(goals[1].value, []);
  }
});

test("an incomplete list preserves confirmed answers without completing the goal", async () => {
  const { result } = await assess(inquiry, [turn("Yes, 6:45 works. There might be another time, but I'm not sure.")], [
    answer("table_available", true), answer("offered_time", ["18:45"], "unverified"),
  ]);
  assert.equal(result.outcome.status, "partial");
  assert.equal(result.goals[1].status, "unverified");
  assert.deepEqual(result.goals[1].value, ["18:45"]);
});

test("list captures validate every answer and retain the usable values", () => {
  const goals = scoreGoals({ goals: [
    { key: "time", capture: "time" }, { key: "date", capture: "date" },
    { key: "count", capture: "number" }, { key: "names", capture: "text" },
  ] }, [
    answer("time", ["18:45", "25:30"]), answer("date", ["2026-12-11", "2026-12-18"]),
    answer("count", [0, 2]), answer("names", [" Main dining room "]),
  ]);
  assert.deepEqual(goals.map(({ status, value }) => [status, value]), [
    ["unverified", ["18:45"]],
    ["met", ["2026-12-11", "2026-12-18"]],
    ["met", [0, 2]],
    ["met", ["Main dining room"]],
  ]);
});

test("callbacks retain the condition on an unresolved goal and use known prerequisite answers", () => {
  const { plan } = buildBrief(inquiry);
  const unverified = JSON.parse(JSON.stringify(scoreGoals(plan)));
  assert.deepEqual(unverified[1].when, offeredTime.when);
  assert.deepEqual(unresolvedGoalItems(unverified), [
    available.criterion,
    `Only if the answer to "${available.criterion}" is yes: ${offeredTime.criterion}`,
  ]);
  assert.deepEqual(unresolvedGoalItems(scoreGoals(plan, [answer("table_available", true)])), [offeredTime.criterion]);
  assert.deepEqual(unresolvedGoalItems(scoreGoals(plan, [answer("table_available", false)])), []);
});

test("a scheduling-free audio test can pass with one plain-language criterion", async () => {
  const job = { ...inquiry, request: { ...inquiry.request,
    goal_type: "general", summary: "Test audio", opening_ask: "Is the audio clear?",
    success_when: "The person confirms the audio is clear.",
  } };
  const { result } = await assess(job, [turn("Yes, your audio is clear.")], [answer("goal_1", null)]);
  assert.equal(result.outcome.status, "completed");
  assert.equal(result.goals[0].status, "met");
});

test("a delivered message is successful, with distinct voicemail and no-answer outcomes", async () => {
  const job = { ...inquiry, request: { ...inquiry.request, goal_type: "message",
    summary: "Tell the office I will call back on Monday.", opening_ask: "May I leave a message?",
    success_when: "The message about calling back Monday was delivered.",
  } };
  const { result } = await assess(job, [{ role: "assistant", text: "Please tell the office I'll call back Monday." }],
    [answer("message_delivered", null), answer("goal_1", null)], { voicemail: true });
  assert.equal(result.outcome.status, "message_left");
  const brief = buildBrief(job);
  assert.match(brief.instructions, /actual message requested here: "Tell the office I will call back on Monday."/);
  const fetchImpl = () => assert.fail("No transcript should need analysis");
  const voicemail = await analyzeCall({ ...brief, transcript: [], voicemail: true, fetchImpl });
  assert.equal(voicemail.outcome.status, "voicemail");
  const unanswered = await analyzeCall({ ...brief, transcript: [], finalStatus: "no-answer", fetchImpl });
  assert.equal(unanswered.outcome.status, "no_answer");
  assert.equal(unanswered.goals[0].status, "unverified");
});

test("an explicit booking requires a confirmed reservation and captures confirmed details", async () => {
  const job = {
    ...inquiry,
    request: { ...inquiry.request, goal_type: "booking", preferred: legacyJob.request.preferred, success_when: "Confirm a reservation for two." },
  };
  const confirmed = buildBrief(job).plan.goals.map(({ key }) => answer(key, null));
  const { result, request } = await assess(job, [turn("You're booked for two at noon, reference XYZ.")], confirmed, {
    booked_date: "2026-12-06", booked_time: "12:00", confirmation_ref: "XYZ",
  });
  assert.equal(result.outcome.status, "booked");
  assert.equal(result.custom_analysis_data.booked_time, "12:00");
  assert.equal(result.custom_analysis_data.booked_date, "2026-12-06");
  assert.equal(result.custom_analysis_data.confirmation_ref, "XYZ");
  assert.match(request.input[1].content, /Authorized scheduling windows: \[\{"date":"2026-12-06","earliest":"11:15","latest":"12:45"\}\]/);
  const offered = await assess(job, [turn("Noon is available, but call back to book.")], [], { follow_up: true, booked_time: "12:00" });
  assert.equal(offered.result.outcome.status, "needs_follow_up");
  assert.equal(offered.result.custom_analysis_data.booked_time, undefined);
});

test("the booking preview, prompt, and scorer share inherited profile confirmations", async () => {
  const job = {
    ...inquiry, call_type: "haircut",
    scenario_details: { stylist: "Mia", service_type: "a trim" },
    request: {
      ...inquiry.request, goal_type: "booking", preferred: legacyJob.request.preferred,
      summary: "Book a haircut.", opening_ask: "Can I book a haircut?",
      success_when: "Confirm a booking at noon.",
    },
  };
  const { instructions, plan } = buildBrief(job);
  const preview = readback(job).join("\n");
  for (const text of [preview, instructions]) {
    assert.match(text, /the service/);
    assert.match(text, /the requested stylist, Mia/);
  }
  const reported = plan.goals
    .filter(({ criterion }) => criterion !== "the service" && !criterion.includes("Mia"))
    .map(({ key }) => answer(key, null));
  const { result, request } = await assess(job, [turn("You're booked at noon.")], reported);
  assert.equal(result.outcome.status, "partial");
  assert.match(result.custom_analysis_data.unmet_items, /the service/);
  assert.match(result.custom_analysis_data.unmet_items, /the requested stylist, Mia/);
  assert.match(request.input[1].content, /Booking details: \{"stylist":"Mia","service_type":"a trim"\}/);

  const anyStylist = { ...job, scenario_details: { stylist: "first available" } };
  assert.equal(buildBrief(anyStylist).plan.goals.some(({ criterion }) => /stylist/.test(criterion)), false);
});

test("the booking scorer receives mandatory constraints before it assesses the booking", async () => {
  const job = {
    ...inquiry,
    constraints: ["Wheelchair access needed."],
    request: { ...inquiry.request, goal_type: "booking", preferred: legacyJob.request.preferred, success_when: "Confirm a reservation." },
  };
  const { result, request } = await assess(job, [turn("We can reserve a table, but there is no wheelchair access.")], [
    answer("booking_confirmed", null, "missed"),
  ]);
  assert.match(request.input[0].content, /booking confirmation goal missed if any mandatory booking constraint is contradicted/);
  assert.match(request.input[1].content, /Booking confirmation goal key: booking_confirmed/);
  assert.match(request.input[1].content, /Mandatory booking constraints: \["Wheelchair access needed\."\]/);
  assert.equal(result.goals[0].status, "missed");
  assert.equal(result.outcome.successful, false);
  assert.equal(result.outcome.status, "failed");
});

test("an inquiry remains partial when it gets the hours but leaves a required accommodation unanswered", async () => {
  const job = {
    ...inquiry, constraints: ["Confirm wheelchair access."],
    request: {
      ...inquiry.request, summary: "Ask when they close.", opening_ask: "When do you close?",
      success_when: [{ key: "closing_time", criterion: "Find the closing time.", capture: "time" }],
    },
  };
  assert.match(readback(job).join("\n"), /constraint_1: Confirm wheelchair access/);
  const { result, request } = await assess(job, [turn("We close at 7:30 PM.")], [answer("closing_time", ["19:30"])]);
  assert.match(request.input[1].content, /Mandatory call constraints: \["Confirm wheelchair access\."\]/);
  assert.equal(result.outcome.status, "partial");
  assert.deepEqual(result.goals[0].value, ["19:30"]);
  assert.equal(result.goals[1].status, "unverified");
  const constraintsOnly = await assess(job, [turn("Yes, we have wheelchair access.")], [answer("constraint_1", null)]);
  assert.equal(constraintsOnly.result.outcome.status, "failed");
});

test("booking analysis can compare the confirmed name with the expected name", async () => {
  const job = {
    ...inquiry, call_type: "dentist", principal: { name: "Jamie Example" },
    request: { ...inquiry.request, goal_type: "booking", preferred: legacyJob.request.preferred, summary: "Book a cleaning." },
  };
  const { result, request } = await assess(job, [turn("The booking is under Morgan Example.")], [
    answer("booking_confirmed", null, "missed"),
  ]);
  assert.match(request.input[1].content, /Expected booking name: "Jamie Example"/);
  assert.match(request.input[0].content, /an explicit different name does not satisfy the booking/);
  assert.equal(result.outcome.successful, false);

  const anonymous = await assess({ ...job, principal: { ...job.principal, anonymous: true } }, [turn("We have a time.")], []);
  assert.doesNotMatch(anonymous.request.input[1].content, /Jamie Example|Expected booking name/);
});

test("the booking prompt and scorer use the same party-size limit", async () => {
  const job = {
    ...inquiry, call_type: "restaurant_reservation",
    request: {
      ...inquiry.request, goal_type: "booking", preferred: legacyJob.request.preferred,
      summary: "Book a table for two.", success_when: "Confirm the reservation.",
      party_size: 2, max_party_size: 3,
    },
  };
  assert.match(buildBrief(job).instructions, /Never accept a booking for more than 3 people/);
  const { result, request } = await assess(job, [turn("The table is reserved for four.")], [
    answer("booking_confirmed", null, "missed"),
  ]);
  assert.match(request.input[1].content, /Booking details: \{"party_size":2,"max_party_size":3\}/);
  assert.match(request.input[0].content, /A reservation over that maximum does not satisfy the booking/);
  assert.equal(result.outcome.successful, false);
});

test("legacy bookings keep the existing analysis contract", async () => {
  const { result, request } = await assess(legacyJob, [turn("You're booked at noon.")], undefined,
    { status: "booked", call_successful: true, booked_time: "12:00" });
  assert.equal(result.outcome.status, "booked");
  assert.equal(result.custom_analysis_data.booked_time, "12:00");
  assert.equal(result.goals, undefined);
  assert.match(request.input[1].content, /Must confirm:/);
});

test("Seattle handoff can be captured without a second live tool signal", async () => {
  for (const job of [legacyJob, inquiry]) {
    const { request, result } = await assess(job, [
      turn("Please allow me to connect you with a member of our Royal Service team."),
      turn("We are presently assisting other guests."),
      turn("Good evening, thank you for calling Fairmont Olympic. How may I assist you?"),
      { role: "assistant", text: "I'm an AI assistant. Does your gym have a Peloton?" },
      turn("Yes ma'am, we do."),
    ], [], { transfer_completed: true });
    assert.ok(request.text.format.schema.required.includes("transfer_completed"));
    assert.equal(result.custom_analysis_data.transfer_completed, true);
  }
});

test("hold alone does not establish transfer completion or change non-inquiry analysis", async () => {
  const hold = [turn("Please remain on the line.")];
  const { result } = await assess(inquiry, hold, [], { transfer_completed: false });
  assert.equal(result.custom_analysis_data.transfer_completed, false);
  const other = await assess({ ...legacyJob, call_type: "appointment_confirmation" }, hold, []);
  assert.ok(!other.request.text.format.schema.required.includes("transfer_completed"));
});

test("a goal to connect the user needs the user to have joined", async () => {
  const brief = buildBrief({ ...inquiry, request: { ...inquiry.request, goal_type: "general",
    success_when: [{ key: "connect", criterion: "Connect me with a person at the front desk." }] } });
  const assessCall = async (ownerJoined, requires = true, status = "met", value = null) => {
    let request;
    const result = await analyzeCall({
      ...brief, ownerJoined, apiKey: "test-placeholder", transcript: [turn("Front desk, this is Vivian.")],
      fetchImpl: async (_url, options) => {
        request = JSON.parse(options.body);
        return { ok: true, json: async () => ({ output_text: JSON.stringify({
          goals: [{ ...answer("connect", value), status, requires_user_on_call: requires }],
        }) }) };
      },
    });
    return { result, request };
  };
  const missed = await assessCall(false);
  assert.equal(missed.result.goals[0].status, "missed");
  assert.equal(missed.result.outcome.successful, false);
  assert.match(missed.request.input[1].content, /The user never joined the call/);
  assert.ok(missed.request.text.format.schema.properties.goals.items.required.includes("requires_user_on_call"));
  const unsure = await assessCall(false, true, "unverified");
  assert.equal(unsure.result.goals[0].status, "missed");
  const captured = await assessCall(false, true, "met", true);
  assert.equal(captured.result.goals[0].value, null);
  // Even if no goal is flagged, the call itself is not a success without the user.
  const unflagged = await assessCall(false, false);
  assert.equal(unflagged.result.outcome.status, "partial");
  assert.equal(unflagged.result.call_successful, false);
  const joined = await assessCall(true);
  assert.equal(joined.result.goals[0].status, "met");
  assert.equal(joined.result.outcome.successful, true);
  const ordinary = await assessCall(undefined);
  assert.equal(ordinary.result.goals[0].status, "met");
  assert.doesNotMatch(ordinary.request.input[1].content, /never joined/);
  assert.equal("requires_user_on_call" in ordinary.request.text.format.schema.properties.goals.items.properties, false);
});

test("the call log settles whether the user joined, and the model judges the rest of the goal", async () => {
  const brief = buildBrief({ ...inquiry, request: { ...inquiry.request, goal_type: "general",
    success_when: [{ key: "connect", criterion: "A person in the loans department is on the line and I am connected." }] } });
  const score = async (goal, extra = {}) => {
    let request;
    const result = await analyzeCall({
      ...brief, ownerJoined: true, finalStatus: "completed", apiKey: "test-placeholder",
      transcript: [turn("Sample Bank, this is Vivian.")], ...extra,
      fetchImpl: async (_url, options) => {
        request = JSON.parse(options.body);
        return { ok: true, json: async () => ({ output_text: JSON.stringify({
          goals: [{ ...answer("connect", null), requires_user_on_call: true, ...goal }],
        }) }) };
      },
    });
    return { result, goal: result.goals[0], request };
  };
  const doubt = { status: "missed", reason: "The transcript does not show the user being brought on." };
  // Nothing else is open, so doubt about joining cannot fail the goal.
  for (const rest_of_goal of ["none", "met"]) {
    const { result, goal } = await score({ ...doubt, rest_of_goal });
    assert.equal(goal.status, "met");
    assert.equal(goal.reason, "The user joined the call.");
    assert.equal(result.outcome.status, "completed");
  }
  // A general representative answered. Do not claim the department, or call it a failure.
  const front = await score({ status: "missed", rest_of_goal: "unverified", reason: "Vivian did not name a department." });
  assert.equal(front.goal.status, "unverified");
  assert.equal(front.goal.reason, "The user joined the call. Vivian did not name a department.");
  assert.equal(front.result.outcome.status, "partial");
  assert.equal(front.result.call_successful, false);
  assert.match(front.request.input[1].content, /This log is conclusive/);
  assert.ok(front.request.text.format.schema.properties.goals.items.required.includes("rest_of_goal"));
  // An explanation that denies the join gives way to the log.
  const denied = await score({ status: "missed", rest_of_goal: "unverified", reason: "The user never joined; the department was not confirmed." });
  assert.equal(denied.goal.reason, "The user joined the call. The rest of the goal was not confirmed.");
  // A yes/no goal about joining is answered by the log, so dependent goals still apply.
  const yesNo = buildBrief({ ...inquiry, request: { ...inquiry.request, goal_type: "general", success_when: [
    { key: "connect", criterion: "Whether I was connected.", capture: "boolean" },
    { key: "name", criterion: "Who answered.", capture: "text", when: { goal: "connect", equals: true } }] } });
  for (const value of [null, false]) {
    const { result } = await score({ ...doubt, value, rest_of_goal: "none" }, yesNo);
    assert.deepEqual([result.goals[0].status, result.goals[0].value], ["met", true]);
    assert.equal(result.goals[1].status, "unverified");
  }
  // A "met" status cannot hide an unconfirmed department.
  assert.equal((await score({ status: "met", rest_of_goal: "unverified" })).goal.status, "unverified");
  // Meeting the rest of the goal never makes up for a user who did not join.
  const absent = await score({ status: "met", rest_of_goal: "met" }, { ownerJoined: false });
  assert.equal(absent.goal.status, "missed");
  assert.equal(absent.result.outcome.status, "failed");
  assert.doesNotMatch(absent.request.input[1].content, /This log is conclusive/);
});

test("an older job is not a success without the user, whichever field claims it", async () => {
  for (const [status, call_successful] of [["completed", false], ["booked", false], ["completed", true]]) {
    const result = await analyzeCall({
      ...buildBrief(legacyJob), ownerJoined: false, apiKey: "test-placeholder", transcript: [turn("Front desk.")],
      fetchImpl: async () => ({ ok: true, json: async () => ({ output_text: JSON.stringify({ status, call_successful, unmet_items: "" }) }) }),
    });
    assert.equal(result.outcome.status, "failed");
    assert.equal(result.outcome.successful, false);
  }
});
