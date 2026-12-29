// File-backed store for call records and inbound texts. One JSON file per call
// or text, under CALLWRIGHT_RESULTS_DIR, else <CALLWRIGHT_DATA_DIR>/results,
// else ./results (gitignored).
//
// Load .env before RESULTS_DIR is chosen. This module can be imported before
// config.mjs finishes, and dotenv does not override variables already set.
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

const { atomicWrite } = createRequire(import.meta.url)("../../json-store.js");
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
dotenv.config({ path: [path.resolve(".env"), path.join(repoRoot, ".env")], quiet: true });

const DATA_DIR = process.env.CALLWRIGHT_DATA_DIR || process.env.DATA_DIR || ".";
export const RESULTS_DIR = path.resolve(process.env.CALLWRIGHT_RESULTS_DIR || path.join(DATA_DIR, "results"));
export const SMS_DIR = path.join(RESULTS_DIR, "sms");
const BRIDGE_NOTES = path.join(RESULTS_DIR, "bridge-notes");

function stamp(iso) { return String(iso || new Date().toISOString()).replace(/[:.]/g, "-"); }

export function saveCall(record) {
  if (record.attached) {
    mkdirSync(BRIDGE_NOTES, { recursive: true });
    const file = path.join(BRIDGE_NOTES, encodeURIComponent(record.callSid) + ".json");
    atomicWrite(file, JSON.stringify(record));
    return file;
  }
  mkdirSync(RESULTS_DIR, { recursive: true });
  // A notetaker updates the same metadata record from dialing through discard.
  const time = record.notetaker ? record.startedAt : record.endedAt;
  const file = path.join(RESULTS_DIR, `${stamp(time)}_${record.callSid}.json`);
  atomicWrite(file, JSON.stringify(record, null, 2));
  return file;
}

function readJsonDir(dir) {
  let names = [];
  try { names = readdirSync(dir).filter((n) => n.endsWith(".json")); } catch { return []; }
  return names
    .sort()                       // file names start with an ISO timestamp
    .reverse()                    // newest first
    .map((n) => { try { return JSON.parse(readFileSync(path.join(dir, n), "utf8")); } catch { return null; } })
    .filter(Boolean);
}

export function listCalls({ limit = 10, direction, client } = {}) {
  return readJsonDir(RESULTS_DIR)
    .filter((r) => r.callSid && (!direction || r.direction === direction))
    .filter((r) => !r.notetaker || client === r.placedBy)
    .slice(0, limit);
}

export function getCall(callSid, client) {
  return readJsonDir(RESULTS_DIR).find((r) => r.callSid === callSid && (!r.notetaker || client === r.placedBy)) || null;
}

// Rate limits include private calls across clients and both paid phone legs.
export function dialHistory() {
  return readJsonDir(RESULTS_DIR).filter(r => r.direction === "outbound").slice(0, 200)
    .flatMap(r => r.notetaker ? r.attempts : [{ to: r.to, startedAt: r.startedAt || r.endedAt },
      ...(r.ownerAttempt ? [r.ownerAttempt] : [])]);
}

export const mayReadNote = (r, client) => Boolean(client) && (r.placedBy === client || Boolean(r.readers?.includes(client)));

export function privateNote(id, client) {
  try {
    const r = JSON.parse(readFileSync(path.join(BRIDGE_NOTES, encodeURIComponent(id) + ".json"), "utf8"));
    if (r.callSid === id && mayReadNote(r, client)) return r;
  } catch { /* Direct calls live in the ordinary results directory. */ }
  const r = getCall(id, client);
  return r?.notetaker ? r : null;
}

export function pendingNote() {
  return readJsonDir(RESULTS_DIR).find(r => r.notetaker && !r.endedAt)
    ?? readJsonDir(BRIDGE_NOTES).find(r => !r.endedAt);
}

// Compare phone numbers by their national digits (ignores +, spaces, a leading US 1).
export function sameNumber(a, b) {
  const d = (s) => String(s || "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
  const x = d(a), y = d(b);
  return Boolean(x) && x.length >= 7 && x === y;
}

// Most recent outbound call we placed TO this number within `days`, or null.
// Test calls (dialed somewhere other than the business, e.g. via test_to) are
// skipped: that number is the owner's own phone, not the business calling back.
export function findRecentOutboundTo(number, { days = 14, now = Date.now() } = {}) {
  if (!number) return null;
  const cutoff = now - days * 86400000;
  return readJsonDir(RESULTS_DIR).find((r) =>
    r.direction === "outbound" && !r.notetaker && !r.testCall && sameNumber(r.to, number) && Date.parse(r.startedAt || r.endedAt) >= cutoff,
  ) || null;
}

// Inbound calls recorded as callbacks for an outbound call, newest first.
export function listCallbacksFor(callSid) {
  return readJsonDir(RESULTS_DIR).filter((r) => r.direction === "inbound" && r.relatedCallId === callSid);
}

export function listSms({ limit = 10 } = {}) {
  return readJsonDir(SMS_DIR).slice(0, limit);
}

// Inbound texts linked to an outbound call (sent from a number we called), newest first.
export function listTextsFor(callSid) {
  return readJsonDir(SMS_DIR).filter((s) => s.relatedCallId === callSid);
}

// "+15550001111" -> "***1111". Short codes (under 7 digits) are business
// identifiers, not personal numbers, so they stay readable.
export function maskNumber(n) {
  if (!n) return null;
  const s = String(n);
  const digits = s.replace(/\D/g, "");
  if (!digits) return "***";
  if (digits.length < 7) return s;
  return `***${digits.slice(-4)}`;
}

// Pull a 4-8 digit one-time code out of a text. Prefers a number right after
// a code keyword ("code", "OTP", "PIN", ...); otherwise the first standalone
// 4-8 digit number that isn't part of a phone number, preferring non-years.
// Accepts "123 456" / "123-456" split codes. Returns null if none.
export function extractCode(body) {
  const t = String(body || "");
  const kw = t.match(/\b(?:code|otp|passcode|pass code|pin|verification|one[- ]time)\b[^\d\n]{0,25}(\d{3,4}[- ]\d{3,4}|\d{4,8})(?![\d-])/i);
  if (kw) {
    const c = kw[1].replace(/\D/g, "");
    if (c.length >= 4 && c.length <= 8) return c;
  }
  const re = /(?<![\d+(]|\d[-. )])(\d{3}[- ]\d{3}|\d{4,8})(?!\d|[-. ]\d)/g;
  const found = [...t.matchAll(re)].map((m) => m[1].replace(/\D/g, ""));
  if (!found.length) return null;
  return found.find((c) => !/^(19|20)\d\d$/.test(c)) || found[0];
}
