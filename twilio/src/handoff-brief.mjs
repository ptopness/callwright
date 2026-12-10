// Short, factual lines for a warm handoff. The briefing is spoken only to the
// owner. The introduction is spoken to both sides after the owner presses 1.
// Missing details are left out or named as missing. Nothing here is hardcoded
// to one person: the principal name is whoever the server is configured for.

function clean(value) {
  return String(value || "").replace(/\s+/g, " ").replace(/^[,.\s]+|[,.\s]+$/g, "").trim();
}

function clip(value, max = 120) {
  const text = clean(value);
  if (text.length <= max) return text;
  return text.slice(0, max).replace(/\s+\S*$/, "").trim();
}

function firstMatch(text, patterns) {
  for (const pattern of patterns) {
    const found = pattern.exec(text);
    if (found?.[1]) return clip(found[1], 80);
  }
  return "";
}

function callerNameFrom(text) {
  return firstMatch(text, [
    /\bmy name is\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/,
    /\bthis is\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/,
    /\bI am\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/,
    /\bI'm\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/,
  ]);
}

function organizationFrom(text) {
  return firstMatch(text, [
    /\bfrom\s+([A-Z][\w&'’-]+(?:\s+[\w&'’-]+){0,3})/,
    /\bwith\s+([A-Z][\w&'’-]+(?:\s+[\w&'’-]+){0,3})/,
    /\bat\s+([A-Z][\w&'’-]+(?:\s+[\w&'’-]+){0,3})/,
  ]);
}

function reasonFrom(text) {
  return firstMatch(text, [
    /\bcalling about\s+([^.]{3,120})/,
    /\bregarding\s+([^.]{3,120})/,
    /\babout\s+([^.]{3,120})/,
  ]);
}

function userText(transcript) {
  return (transcript || [])
    .filter((turn) => turn && (turn.role === "user" || turn.role === "caller") && typeof turn.text === "string")
    .map((turn) => turn.text.trim())
    .filter(Boolean)
    .join(" ");
}

// Conversation first. An armed rule fills only the gaps: its label is who or
// where they are calling from, and its evidence note is why.
export function extractHandoffContext({ transcript = [], rule = null } = {}) {
  const said = userText(transcript);
  return {
    callerName: callerNameFrom(said),
    // The caller's own words win. The rule's label fills only a missing organization.
    organization: organizationFrom(said) || clip(rule?.label, 80),
    reason: reasonFrom(said) || clip(rule?.evidence, 120),
  };
}

function whoPhrase(context) {
  if (context.callerName && context.organization) return `${context.callerName} from ${context.organization}`;
  if (context.callerName) return context.callerName;
  if (context.organization) return `a caller from ${context.organization}`;
  if (!context.reason) return "a caller who didn't give a reason";
  return "a caller";
}

export function briefingLine(principalName, context = {}) {
  const who = whoPhrase(context);
  const reason = context.reason
    ? ` They're calling about ${context.reason}.`
    : (context.callerName || context.organization) ? "" : "";
  // "a caller who didn't give a reason" already covers a missing reason when
  // nothing else is known. When we know who they are but not why, say so once.
  const missingWhy = !context.reason && (context.callerName || context.organization) ? " They didn't give a reason." : "";
  return `Hi ${principalName || "there"}, ${who} is holding.${reason}${missingWhy} Press 1 to take it.`;
}

export function introductionLine(principalName, context = {}) {
  const principal = principalName || "they";
  const who = whoPhrase(context);
  const about = context.reason ? `, calling about ${context.reason}` : "";
  const toCaller = context.callerName
    ? `${context.callerName}, ${principal}'s on the line now.`
    : `${principal} is on the line now.`;
  return `${principal}, I have ${who}${about}. ${toCaller}`;
}
