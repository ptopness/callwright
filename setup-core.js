// callwright — shared setup core (NON-interactive, reusable).
//
// Both the CLI wizard (init.js) and the future MCP server build on these.
// Nothing here reads stdin or prints prompts, so it is safe to call from an
// MCP tool handler (stdio-owned) as well as from the terminal wizard.
//
// Responsibilities:
//   - verify a Retell API key (and list agents)
//   - list phone numbers; resolve a from-number
//   - reuse-or-create the generic agent
//   - load/save config.json
//   - report setup status / what's missing (for onboarding prompts)
//   - set principal identity + facts (data the LLM gathered in chat)
//   - guard: tell a caller (LLM) when setup is incomplete before place_call

const fs = require("fs");
const { readJson: loadJson, writeJson } = require("./json-store");
const crypto = require("crypto");
const paths = require("./paths");

const BASE = "https://api.retellai.com";
const CONFIG_PATH = paths.CONFIG_PATH;
const AGENTS_PATH = paths.AGENTS_PATH;
const DEFAULT_PROMPT_FILE = "generic-prompt.md";

// The webhook_url to bake into agents so Retell posts call_analyzed back to this
// server for auto-learn. Returns null if no public URL is configured.
function webhookUrl() {
  const base = (process.env.CALLWRIGHT_PUBLIC_URL || "").replace(/\/+$/, "");
  return base ? `${base}/webhook/retell` : null;
}

// Generic post-call analysis (single source of truth; init/setup-agent reuse).
const POST_CALL_ANALYSIS = [
  {
    type: "system-presets",
    name: "call_successful",
    required: true,
    description:
      "True only when the agent actually completed the stated objective using a reliable answer or commitment. " +
      "A connected call alone is not successful. A misunderstood or merely adjacent answer is not success. " +
      "If the objective explicitly requires human confirmation, an automated answer alone is not sufficient.",
  },
  {
    type: "enum",
    name: "status",
    description:
      "Final result. Use booked only when an actual reservation, appointment, or commitment was created. " +
      "Use completed when the objective was achieved without a booking, including reliable information regardless " +
      "of whether the answer was yes or no. Use failed when no reliable answer or required commitment was obtained.",
    choices: ["booked", "completed", "failed", "voicemail", "callback_needed", "escalated"],
  },
  { type: "string", name: "booked_date", description: "Agreed date, or empty." },
  { type: "string", name: "booked_time", description: "Agreed time, or empty." },
  { type: "string", name: "confirmation_ref", description: "Any confirmation name/number." },
  { type: "boolean", name: "accommodations_ok", description: "Were special requests accepted." },
  { type: "string", name: "unmet_items", description: "Anything not achieved, or why it failed." },
  { type: "string", name: "unanswered_questions",
    description: "List any questions the business asked that the agent could NOT answer or had to defer to the principal. Empty if none." },
];

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function buildPostCallAnalysisPatch(agent) {
  const current = (agent && agent.post_call_analysis_data) || [];
  const managedNames = new Set(POST_CALL_ANALYSIS.map((field) => field.name));
  const customFields = current.filter((field) => field && !managedNames.has(field.name));
  const desired = [...POST_CALL_ANALYSIS, ...customFields];
  return stableJson(current) === stableJson(desired)
    ? null
    : { post_call_analysis_data: desired };
}

function sha256(value) {
  return crypto.createHash("sha256").update(String(value || ""), "utf8").digest("hex");
}

function buildPromptAnalysisPlan(agent, llm, prompt) {
  const desiredPrompt = String(prompt || "");
  const llmPatch = llm && llm.general_prompt === desiredPrompt
    ? {}
    : { general_prompt: desiredPrompt };
  const agentPatch = buildPostCallAnalysisPatch(agent) || {};
  const events = Array.isArray(agent && agent.webhook_events) ? agent.webhook_events : [];
  const warnings = [];
  if (agent && agent.webhook_url && !events.includes("call_analyzed")) {
    warnings.push("agent_missing_call_analyzed_webhook_event");
  }
  return {
    target: {
      agent_id: agent && agent.agent_id,
      agent_version: agent && (agent.version ?? null),
      agent_is_published: agent && (agent.is_published ?? null),
      llm_id: llm && llm.llm_id,
      llm_version: llm && (llm.version ?? null),
      response_engine_version: agent && agent.response_engine
        ? (agent.response_engine.version ?? null)
        : null,
    },
    changes: {
      llm: Object.keys(llmPatch),
      agent: Object.keys(agentPatch),
    },
    prompt: {
      changed: Boolean(llmPatch.general_prompt),
      current_sha256: sha256(llm && llm.general_prompt),
      desired_sha256: sha256(desiredPrompt),
    },
    analysis: {
      changed: Boolean(agentPatch.post_call_analysis_data),
      current_fields: ((agent && agent.post_call_analysis_data) || []).map((field) => field.name),
      desired_fields: POST_CALL_ANALYSIS.map((field) => field.name),
    },
    warnings,
    llmPatch,
    agentPatch,
  };
}

function withVersion(path, version) {
  return `${path}?version=${encodeURIComponent(String(version))}`;
}

async function syncPromptAndAnalysis(key, agentId, prompt, {
  api = apiCall,
  dryRun = false,
  agentVersion = "latest",
} = {}) {
  const initialAgent = await api(key, "GET", withVersion(`/get-agent/${agentId}`, agentVersion));
  const resolvedAgentVersion = initialAgent.version;
  if (!Number.isInteger(resolvedAgentVersion)) {
    throw new Error("Retell agent response did not include a numeric version.");
  }
  const agent = initialAgent;
  const llmId = agent.response_engine && agent.response_engine.llm_id;
  if (!llmId) throw new Error("Agent has no retell-llm engine; cannot update prompt.");
  const llmVersion = agent.response_engine.version;
  if (!Number.isInteger(llmVersion)) {
    throw new Error("Agent response engine did not include a numeric LLM version.");
  }
  const llm = await api(key, "GET", withVersion(`/get-retell-llm/${llmId}`, llmVersion));
  if (llm.version !== llmVersion) {
    throw new Error(`LLM version mismatch: agent uses ${llmVersion}, Retell returned ${llm.version}.`);
  }
  const plan = buildPromptAnalysisPlan(agent, llm, prompt);

  if (dryRun) return { ...plan, applied: false, verified: false };

  if (plan.changes.llm.length) {
    await api(key, "PATCH", withVersion(`/update-retell-llm/${llmId}`, llmVersion), plan.llmPatch);
  }
  if (plan.changes.agent.length) {
    await api(key, "PATCH", withVersion(`/update-agent/${agentId}`, resolvedAgentVersion), plan.agentPatch);
  }

  if (!plan.changes.llm.length && !plan.changes.agent.length) {
    return { ...plan, applied: false, verified: true };
  }

  const updatedAgent = await api(key, "GET", withVersion(`/get-agent/${agentId}`, resolvedAgentVersion));
  const updatedLlm = await api(key, "GET", withVersion(`/get-retell-llm/${llmId}`, llmVersion));
  if (updatedLlm.version !== llmVersion) {
    throw new Error(`LLM version mismatch after update: expected ${llmVersion}, got ${updatedLlm.version}.`);
  }
  const remaining = buildPromptAnalysisPlan(updatedAgent, updatedLlm, prompt);
  if (remaining.changes.llm.length || remaining.changes.agent.length) {
    const error = new Error("Retell prompt/analysis update did not converge.");
    error.remainingChanges = remaining.changes;
    throw error;
  }
  return { ...plan, applied: true, verified: true };
}

// ---- low-level ----
async function apiCall(key, method, path, body) {
  const opts = { method, headers: { Authorization: `Bearer ${key}` } };
  if (body) { opts.headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(body); }
  const resp = await fetch(BASE + path, opts);
  const text = await resp.text();
  if (!resp.ok) throw new Error(`${method} ${path} -> ${resp.status}\n${text}`);
  return text ? JSON.parse(text) : {};
}

function loadConfig() {
  const c = loadJson(CONFIG_PATH, {});
  c.retell = c.retell || {};
  c.agents = c.agents || {};
  c.principal = c.principal || {};
  return c;
}
function saveConfig(config) {
  writeJson(CONFIG_PATH, config);
  return config;
}

function loadPromptText(file = DEFAULT_PROMPT_FILE) {
  // Volume-first: a runtime-added language's prompt persists on the volume and
  // overrides the image; en/ja seeds ship in the image.
  const raw = fs.readFileSync(paths.resolveAsset(file), "utf8");
  const cut = raw.indexOf("# ---");
  return (cut > -1 ? raw.slice(0, cut) : raw).trim();
}

// ---- Retell infra ----
// List voice agents via the unified v2 endpoint (POST /v2/list-agents), reading
// `items` and following pagination. Replaces the deprecated GET /list-agents
// (removed 2026-07-31). The channel filter preserves the old voice-only behavior.
async function listAgents(key) {
  if (!key) throw new Error("No RETELL_API_KEY provided.");
  return listAgentsWith((method, path, body) => apiCall(key, method, path, body));
}
async function listAgentsWith(api) {
  const out = [];
  let pageKey;
  do {
    const body = { filter_criteria: { channel: { type: "string", op: "eq", value: "voice" } } };
    if (pageKey) body.pagination_key = pageKey;
    const resp = await api("POST", "/v2/list-agents", body);
    const items = Array.isArray(resp) ? resp : (resp.items || []);
    out.push(...items);
    pageKey = (!Array.isArray(resp) && resp.has_more) ? resp.pagination_key : null;
  } while (pageKey);
  return out;
}

// Verify a key by listing agents. Returns the agents array (throws if invalid).
async function verifyKey(key) {
  return listAgents(key);
}

async function listNumbers(key) {
  // v2 returns unified pagination ({ items, has_more }); unwrap to an array.
  const resp = await apiCall(key, "GET", "/v2/list-phone-numbers");
  return Array.isArray(resp) ? resp : (resp.items || []);
}

// Auto-resolve a from-number: keep the preferred if still present; else if exactly
// one exists use it; else return { needsChoice, numbers } so the caller can ask.
async function resolveFromNumber(key, preferred) {
  const numbers = await listNumbers(key);
  const have = numbers.map((n) => n.phone_number);
  if (preferred && have.includes(preferred)) return { from_number: preferred, numbers };
  if (numbers.length === 1) return { from_number: have[0], numbers };
  if (numbers.length === 0) return { from_number: null, numbers, needsChoice: true, reason: "no_numbers" };
  return { from_number: null, numbers, needsChoice: true, reason: "multiple" };
}

// Reuse an existing generic agent or create one. Returns { agent_id, created }.
async function ensureGenericAgent(key, { agents, defaultId, promptFile = DEFAULT_PROMPT_FILE, voiceId } = {}) {
  agents = agents || (await verifyKey(key));
  const lc = (a) => (a.agent_name || "").toLowerCase();
  // Canonical English default is an agent named exactly "generic".
  const exact = agents.find((a) => lc(a) === "generic");
  // Honor an existing default ONLY if it's still valid AND not being shadowed by
  // a canonical "generic" (self-heals a default mistakenly set to e.g. generic_ja).
  if (defaultId && agents.some((a) => a.agent_id === defaultId)) {
    if (!exact || defaultId === exact.agent_id) {
      return { agent_id: defaultId, created: false, reused: true };
    }
  }
  // Prefer exact English "generic"; avoid language-suffixed variants (generic_ja).
  const byName =
    exact ||
    agents.find((a) => /generic/i.test(lc(a)) && !/_(ja|jp|es|fr|de|zh|ko|pt|it)$/i.test(lc(a))) ||
    agents.find((a) => /generic/i.test(lc(a)));
  if (byName) return { agent_id: byName.agent_id, created: false, reused: true, matchedByName: true };

  const llm = await apiCall(key, "POST", "/create-retell-llm", {
    general_prompt: loadPromptText(promptFile),
    // Phone etiquette: wait for the callee to answer ("Hello?") before the agent
    // introduces itself. begin_after_user_silence_ms is a fallback if they pick
    // up silently (or an IVR doesn't greet) so we don't wait forever.
    start_speaker: "user",
    begin_message: "",
    begin_after_user_silence_ms: 8000,
    general_tools: [
      { type: "end_call", name: "end_call", description: "End the call when done." },
      { type: "press_digit", name: "press_digit",
        description: "Press a keypad digit to navigate an automated phone menu (IVR).",
        delay_ms: 1500 },
    ],
  });
  const agent = await apiCall(key, "POST", "/create-agent", {
    response_engine: { type: "retell-llm", llm_id: llm.llm_id },
    voice_id: voiceId || process.env.RETELL_VOICE_ID || "11labs-Brian",
    agent_name: "generic",
    language: "en-US",
    max_call_duration_ms: 600000,
    interruption_sensitivity: 0.9,
    voicemail_option: { action: { type: "static_text", text: "{{voicemail_message}}" } },
    post_call_analysis_data: POST_CALL_ANALYSIS,
    webhook_events: ["call_started", "call_ended", "call_analyzed"],
    ...(webhookUrl() ? { webhook_url: webhookUrl() } : {}),
  });
  return { agent_id: agent.agent_id, created: true, llm_id: llm.llm_id };
}

// Detect language-variant generic agents by name convention "generic_<lang>"
// (e.g. generic_ja -> { ja: agent_id }). Lets the MCP/CLI route lang -> agent.
function detectLanguageAgents(agents) {
  const out = {};
  for (const a of agents || []) {
    const m = (a.agent_name || "").toLowerCase().match(/^generic[_-]([a-z]{2,3})$/);
    if (m) out[m[1]] = a.agent_id;
  }
  return out;
}

// Persist resolved infra into config + keep agents.json default in sync.
function applyInfra(config, { from_number, agent_id, by_lang } = {}) {
  if (from_number) config.retell.from_number = from_number;
  if (agent_id) {
    config.agents.default = agent_id;
    const reg = loadJson(AGENTS_PATH, {});
    reg.default = agent_id;
    writeJson(AGENTS_PATH, reg);
  }
  if (by_lang && Object.keys(by_lang).length) {
    config.agents.by_lang = { ...(config.agents.by_lang || {}), ...by_lang };
  }
  return config;
}

// ---- principal grounding ----
// Merge identity + facts the LLM gathered (in chat) or the wizard collected.
function setPrincipal(config, { name, callback_number, facts } = {}) {
  config.principal = config.principal || {};
  if (name != null) config.principal.name = name;
  if (callback_number != null) config.principal.callback_number = callback_number;
  if (facts && typeof facts === "object") {
    config.principal.facts = { ...(config.principal.facts || {}), ...facts };
  }
  return config;
}

// Per-call values that are NOT durable identity — never suggest saving these to
// the standing profile (they belong to a single call).
const EPHEMERAL_FACT_KEYS = new Set([
  "confirmation_number", "confirmation_ref", "confirmation", "booking_ref", "booking_number",
  "reservation_number", "reservation_ref", "otp", "one_time_code", "verification_code", "code", "pin",
]);

// Lazy-save nudge: durable PII furnished for THIS call that the standing profile
// doesn't already have, so the host LLM can offer to save it once (via configure)
// instead of re-asking on every future call. Returns [{ key, type:'new'|'changed' }].
// Excludes anonymous calls and obviously one-off values (confirmation numbers, OTPs).
function unsavedDurableFacts(job, config = loadConfig()) {
  const out = [];
  const p = (job && job.principal) || {};
  if (p.anonymous) return out;
  const standing = (config && config.principal) || {};
  const standingFacts = standing.facts || {};
  if (p.name && !standing.name) out.push({ key: "name", type: "new" });
  if (p.callback_number && !standing.callback_number) out.push({ key: "callback_number", type: "new" });
  const facts = p.facts || {};
  for (const [k, v] of Object.entries(facts)) {
    if (v == null || v === "") continue;
    if (EPHEMERAL_FACT_KEYS.has(String(k).toLowerCase())) continue;
    const saved = standingFacts[k];
    if (saved == null || saved === "") out.push({ key: k, type: "new" });
    else if (String(saved) !== String(v)) out.push({ key: k, type: "changed" });
  }
  return out;
}

// ---- status / guard (drives onboarding prompts) ----
// Report what's configured and what's missing, split by infra vs principal.
function setupStatus(config = loadConfig()) {
  const infraMissing = [];
  if (!config.retell?.from_number) infraMissing.push("retell.from_number");
  if (!(config.agents?.default)) infraMissing.push("agents.default");

  const basicsMissing = [];
  if (!config.principal?.name) basicsMissing.push("name");
  if (!config.principal?.callback_number) basicsMissing.push("callback_number");

  const factKeys = Object.keys(config.principal?.facts || {});
  return {
    infra_ready: infraMissing.length === 0,
    basics_ready: basicsMissing.length === 0,
    ready: infraMissing.length === 0 && basicsMissing.length === 0,
    infra_missing: infraMissing,
    basics_missing: basicsMissing,
    have: {
      from_number: config.retell?.from_number || null,
      default_agent: config.agents?.default || null,
      name: config.principal?.name || null,
      callback_number: config.principal?.callback_number || null,
      fact_keys: factKeys,
    },
  };
}

// Guard for place_call: returns null when OK, or a structured needs_setup object
// instructing the host LLM how to onboard the user (ask basics, call configure).
function guardPlaceCall(config = loadConfig()) {
  const s = setupStatus(config);
  if (s.ready) return null;
  const missing = [...s.infra_missing, ...s.basics_missing];
  const instructions = [];
  if (!s.infra_ready) {
    instructions.push(
      "Infrastructure is not set up. Call run_provisioning (or have the user run `node init.js`) " +
      "to verify the Retell key, select a phone number, and create the generic agent."
    );
  }
  if (!s.basics_ready) {
    instructions.push(
      "Basic principal grounding is missing. Ask the user, in chat, for: " +
      s.basics_missing.join(" and ") +
      " (name is used when a call becomes a booking; callback_number is shared only if a business asks). " +
      "Optionally offer to save a primary/service address. Then call configure with those values."
    );
  }
  return {
    needs_setup: true,
    missing,
    status: s,
    instruction: instructions.join(" "),
  };
}

module.exports = {
  BASE, CONFIG_PATH, AGENTS_PATH, DEFAULT_PROMPT_FILE, POST_CALL_ANALYSIS,
  buildPostCallAnalysisPatch, buildPromptAnalysisPlan, syncPromptAndAnalysis,
  apiCall, listAgentsWith, loadConfig, saveConfig, loadPromptText, webhookUrl,
  verifyKey, listAgents, listNumbers, resolveFromNumber, ensureGenericAgent, applyInfra,
  detectLanguageAgents, setPrincipal, setupStatus, guardPlaceCall,
  unsavedDurableFacts,
};
