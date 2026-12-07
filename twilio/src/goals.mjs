import { z } from "zod";

const criterion = z.string().trim().min(1).max(300);
const goalKey = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);
const structuredGoal = z.strictObject({
  key: goalKey.describe("Unique name for the captured result, e.g. offered_time."),
  criterion,
  capture: z.enum(["boolean", "time", "date", "number", "text"]).optional()
    .describe("Return a single boolean for yes/no, or an array of answers for other types. Times use local HH:MM and dates use YYYY-MM-DD."),
  when: z.strictObject({ goal: goalKey, equals: z.boolean() }).optional()
    .describe("This criterion applies only when an earlier boolean capture has this value."),
});

export const goalRequestFields = {
  goal_type: z.enum(["booking", "information", "message", "general"]).optional()
    .describe("Use booking when authorized to make a reservation or appointment, information for questions, message for delivery, or general for other objectives."),
  success_when: z.union([criterion, z.array(z.union([criterion, structuredGoal])).min(1).max(10)]).optional()
    .describe("What must be achieved. Use text or an ordered list of criteria. Use a named goal with capture to return a typed answer."),
};
const requestGoals = z.object(goalRequestFields);

export function parseGoalRequest(request) {
  return requestGoals.safeParse(request);
}

export function planCallGoals({ request, must_confirm = [], constraints = [] }, confirmations = must_confirm) {
  const { goal_type, success_when, preferred } = request;
  const legacy = !goal_type && success_when === undefined && Boolean(preferred);
  const type = goal_type || "general";
  const scheduling = legacy || type === "booking";
  if (legacy) return { legacy, type, scheduling, goals: [] };

  const criteria = Array.isArray(success_when) ? success_when : [success_when ?? request.summary];
  const keys = new Set(criteria.filter((entry) => typeof entry !== "string").map((entry) => entry.key));
  const reserveKey = (base) => {
    let key = base;
    for (let suffix = 2; keys.has(key); suffix += 1) key = `${base}_${suffix}`;
    keys.add(key);
    return key;
  };
  const goals = criteria.map((entry, i) => typeof entry === "string"
    ? { key: reserveKey(`goal_${i + 1}`), criterion: entry.trim() }
    : { ...entry, criterion: entry.criterion.trim() });
  if (type === "booking") {
    goals.unshift({ key: reserveKey("booking_confirmed"), criterion: "The business confirmed an actual booking within the authorized scheduling windows that matches the requested details and satisfies every mandatory booking constraint." });
  }
  if (type === "message" && success_when !== undefined) {
    goals.unshift({ key: reserveKey("message_delivered"), criterion: `Deliver the requested message: ${request.summary}` });
  }
  for (const [i, item] of confirmations.entries()) {
    const text = item.trim();
    if (text && !goals.some((goal) => goal.criterion === text && !goal.when)) {
      goals.push({ key: reserveKey(`must_confirm_${i + 1}`), criterion: text });
    }
  }
  const requiredConstraints = constraints.map((item) => item.trim()).filter(Boolean);
  for (const [i, criterion] of requiredConstraints.entries()) {
    if (!goals.some((goal) => goal.criterion === criterion && !goal.when)) {
      goals.push({ key: reserveKey(`constraint_${i + 1}`), criterion, constraint: true });
    }
  }
  return { legacy, type, scheduling, goals, confirmations, constraints: requiredConstraints };
}

export function validateGoalPlan({ goals, legacy, scheduling }, request) {
  const errors = [];
  if (!legacy && scheduling && !request.preferred) {
    errors.push("/request/preferred is required when goal_type is booking");
  }
  const prior = new Map();
  for (const goal of goals) {
    if (prior.has(goal.key)) errors.push(`/request/success_when contains duplicate goal key "${goal.key}"`);
    if (goal.when && prior.get(goal.when.goal)?.capture !== "boolean") {
      errors.push(`/request/success_when goal "${goal.key}" must reference an earlier boolean capture`);
    }
    prior.set(goal.key, goal);
  }
  return errors;
}

export function describeGoal(goal) {
  const condition = goal.when ? `If ${goal.when.goal} is ${goal.when.equals ? "yes" : "no"}, ` : "";
  const value = goal.capture === "boolean" ? " (capture yes or no)" :
    goal.capture ? ` (capture all matching answers as ${goal.capture} values)` : "";
  return `${goal.key}: ${condition}${goal.criterion}${value}`;
}

export function capturedValue(value, capture) {
  if (capture === "boolean") return typeof value === "boolean" ? value : null;
  if (capture === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || !value.trim()) return null;
  const text = value.trim();
  if (capture === "time") return /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(text) ? text : null;
  if (capture === "date") {
    if (!/^\d{4}-\d\d-\d\d$/.test(text)) return null;
    const date = new Date(text);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === text ? text : null;
  }
  return capture === "text" ? text : null;
}

function scoreCapture(raw, capture) {
  if (!capture) return { value: null, valid: true };
  if (capture === "boolean") {
    const value = capturedValue(raw, capture);
    return { value, valid: value !== null };
  }
  const parsed = Array.isArray(raw) ? raw.map((item) => capturedValue(item, capture)) : [];
  const value = [...new Set(parsed.filter((item) => item !== null))];
  return { value, valid: value.length > 0 && !parsed.includes(null) };
}

// Older records stored one non-boolean answer as a scalar. Keep their score
// and expose the recorded answer in the current shape.
export function formatStoredGoal(goal) {
  if (typeof goal.value === "string" || typeof goal.value === "number") return { ...goal, value: [goal.value] };
  return goal;
}

export function scoreGoals(plan, assessments = []) {
  const results = new Map();
  for (const goal of plan.goals) {
    const previous = results.get(goal.when?.goal);
    const applicable = !goal.when || previous?.value === goal.when.equals;
    const excluded = goal.when && (previous?.status === "not_applicable" || typeof previous?.value === "boolean" && !applicable);
    const empty = goal.capture && goal.capture !== "boolean" ? [] : null;
    const base = {
      key: goal.key, criterion: goal.criterion, value: empty,
      ...(goal.capture && { capture: goal.capture }),
      ...(goal.when && { when: goal.when }),
    };
    let result;
    if (excluded) {
      result = { ...base, status: "not_applicable", reason: "The prerequisite condition did not apply." };
    } else if (!applicable) {
      result = { ...base, status: "unverified", reason: "The prerequisite answer was not established." };
    } else {
      const matches = assessments.filter((assessment) => assessment.key === goal.key);
      const assessment = matches.length === 1 ? matches[0] : null;
      let status = assessment?.status || "unverified";
      let reason = assessment?.reason?.trim() || "The conversation did not establish an answer.";
      const capture = scoreCapture(status === "unverified" && goal.capture === "boolean" ? null : assessment?.value, goal.capture);
      if (status === "met" && !capture.valid) {
        status = "unverified";
        reason = "One or more requested answers could not be verified in the expected format.";
      }
      result = { ...base, status, value: capture.value, reason };
    }
    results.set(goal.key, result);
  }
  return [...results.values()];
}

export function unresolvedGoalItems(goals) {
  const byKey = new Map(goals.map((goal) => [goal.key, goal]));
  return goals.filter(({ status }) => status === "missed" || status === "unverified").map((goal) => {
    if (!goal.when) return goal.criterion;
    const prerequisite = byKey.get(goal.when.goal);
    if (prerequisite?.value === goal.when.equals) return goal.criterion;
    const answer = goal.when.equals ? "yes" : "no";
    return `Only if the answer to "${prerequisite?.criterion || goal.when.goal}" is ${answer}: ${goal.criterion}`;
  });
}

const COMPLETE_STATUS = { booking: "booked", information: "info_gathered", message: "message_left", general: "completed" };

export function goalOutcome(plan, goals, { finalStatus, voicemail, followUp } = {}) {
  const constraints = new Set(plan?.goals.filter((goal) => goal.constraint).map((goal) => goal.key));
  const met = goals.some((goal) => goal.status === "met" && !constraints.has(goal.key));
  const remaining = goals.filter((goal) => goal.status !== "met" && goal.status !== "not_applicable");
  if (finalStatus === "no-answer") return { status: "no_answer", successful: false, reason: "No one answered." };
  if (finalStatus === "busy") return { status: "busy", successful: false, reason: "The line was busy." };
  if (finalStatus === "canceled") return { status: "canceled", successful: false, reason: "The call was canceled." };
  if (finalStatus === "failed") return { status: "failed", successful: false, reason: "The call could not be connected." };
  if (met && !remaining.length) return { status: COMPLETE_STATUS[plan.type], successful: true, reason: "All applicable goals were met." };
  if (met) return { status: "partial", successful: false, reason: `${remaining.length} required goal(s) remain open.` };
  if (voicemail) return { status: "voicemail", successful: false, reason: "The call reached voicemail." };
  if (followUp) return { status: "needs_follow_up", successful: false, reason: "The conversation established that follow-up is needed." };
  return { status: "failed", successful: false, reason: "The conversation did not establish that the call goals were met." };
}
