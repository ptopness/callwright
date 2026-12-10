// Saved "ring me when this number calls" rules. One accepted bridge consumes
// the whole rule. The owner's number is not returned to MCP clients.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { normalizeE164 } from "./sms-allowlist.mjs";
import { maskNumber, sameNumber } from "./store.mjs";

function load(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return Array.isArray(parsed.rules) ? parsed.rules : [];
  } catch {
    return [];
  }
}

function save(file, rules) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ rules }, null, 2));
}

function fresh(rules, now) {
  return rules.filter((rule) => Date.parse(rule.expiresAt) > now);
}

export function createHandoffRules({ file, ownerNumber, now = () => Date.now() } = {}) {
  const owner = normalizeE164(ownerNumber) || "";

  function read() {
    const current = fresh(load(file), now());
    return current;
  }

  return {
    enabled: Boolean(owner),
    ownerNumber: owner,
    list() {
      return read().map((rule) => ({
        rule_id: rule.id,
        caller_numbers_masked: (rule.callerNumbers || []).map(maskNumber),
        label: rule.label || undefined,
        evidence: rule.evidence || undefined,
        expires_at: rule.expiresAt,
        created_at: rule.createdAt,
      }));
    },
    match(callerNumber) {
      if (!owner) return null;
      return read().find((rule) => (rule.callerNumbers || []).some((n) => sameNumber(n, callerNumber))) || null;
    },
    consume(ruleId) {
      if (!ruleId) return false;
      const next = load(file).filter((rule) => rule.id !== ruleId);
      save(file, fresh(next, now()));
      return true;
    },
    cancel(ruleId) {
      const rules = load(file);
      if (!rules.some((rule) => rule.id === ruleId)) return { status: "not_found" };
      save(file, rules.filter((rule) => rule.id !== ruleId));
      return { status: "cancelled" };
    },
    arm({ callerNumber, callerNumbers, targetNumber, label, evidence, expiresInHours } = {}) {
      if (!owner) return { status: "disabled" };
      if (!sameNumber(targetNumber, owner)) return { status: "target_not_configured" };
      const hours = expiresInHours == null ? 24 : Number(expiresInHours);
      if (!Number.isInteger(hours) || hours < 1 || hours > 168) return { status: "invalid_expiry" };
      const raw = [...(callerNumbers || []), callerNumber].filter(Boolean);
      if (!raw.length || raw.length > 20) return { status: "caller_required" };
      const numbers = [];
      for (const value of raw) {
        const n = normalizeE164(value);
        if (!n) return { status: "invalid_caller" };
        if (!numbers.includes(n)) numbers.push(n);
      }
      const at = now();
      const rule = {
        id: randomUUID(),
        callerNumbers: numbers,
        label: label ? String(label).slice(0, 100) : "",
        evidence: evidence ? String(evidence).slice(0, 140) : "",
        createdAt: new Date(at).toISOString(),
        expiresAt: new Date(at + hours * 3600000).toISOString(),
      };
      save(file, [...fresh(load(file), at), rule]);
      return { status: "armed", rule_id: rule.id, expires_at: rule.expiresAt, caller_count: numbers.length };
    },
  };
}
