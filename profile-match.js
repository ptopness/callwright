// callwright: match an open-ended call_type to a scenario profile.
//
// An exact name wins, then an exact alias, then the longest name or alias that
// appears in the call type as whole words. Single words that say nothing about
// the kind of business ("cleaning", "repair") only match exactly, so
// "house_cleaning" is not a dentist call.

const GENERIC = new Set([
  "appointment", "booking", "call", "car", "cleaning", "confirmation", "inquiry", "repair",
  "request", "reservation", "service", "table",
]);

const words = (s) => String(s || "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

function contains(outer, inner) {
  return inner.length > 0 && outer.some((_, i) => inner.every((w, j) => outer[i + j] === w));
}

function matchProfile(profiles, callType) {
  const entries = Object.entries(profiles || {});
  const type = words(callType);
  if (!type.length) return null;
  const typeKey = type.join("_");
  const same = (key) => words(key).join("_") === typeKey;
  const aliases = (p) => (p && p.aliases) || [];

  const exact = entries.find(([name]) => same(name)) || entries.find(([, p]) => aliases(p).some(same));
  if (exact) return exact[0];

  let best = null;
  for (const [name, p] of entries) {
    for (const key of [name, ...aliases(p)].map(words)) {
      if (key.length === 1 && GENERIC.has(key[0])) continue;
      if (contains(type, key) && (!best || key.length > best.length)) best = { name, length: key.length };
    }
  }
  return best ? best.name : null;
}

module.exports = { matchProfile };
