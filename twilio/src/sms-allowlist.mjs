// E.164 helpers with no other imports. config.mjs loads these before the
// results store is created, so a .env path is applied first.
const E164 = /^\+[1-9]\d{6,14}$/;

// 30 days. CALLWRIGHT_SMS_REPLY_WINDOW_HOURS overrides this.
export const SMS_REPLY_WINDOW_HOURS_DEFAULT = 720;

export function normalizeE164(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed.startsWith("+")) return null;
  const n = `+${trimmed.slice(1).replace(/\D/g, "")}`;
  return E164.test(n) ? n : null;
}

export function parseSmsAllowlist(value) {
  const out = [];
  for (const part of String(value ?? "").split(",")) {
    const n = normalizeE164(part);
    if (n && !out.includes(n)) out.push(n);
  }
  return out;
}
