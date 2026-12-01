// Per-assistant MCP tokens (pure; no .env loading).
//   CALLWRIGHT_MCP_TOKENS="claude:<token>,grok:<token>"  -> { "<token>": "claude", ... }
//   CALLWRIGHT_MCP_TOKEN="<token>"                       -> also accepted, named "default"
// Names: 1-32 of [a-z0-9_-]. Tokens shorter than 24 chars are ignored (too guessable).
export function parseMcpTokens(env = process.env) {
  const map = {};
  for (const part of String(env.CALLWRIGHT_MCP_TOKENS || "").split(",")) {
    const i = part.indexOf(":");
    if (i <= 0) continue;
    const name = part.slice(0, i).trim(), token = part.slice(i + 1).trim();
    if (/^[a-z0-9_-]{1,32}$/i.test(name) && token.length >= 24) map[token] = name;
  }
  if (env.CALLWRIGHT_MCP_TOKEN && env.CALLWRIGHT_MCP_TOKEN.length >= 24) map[env.CALLWRIGHT_MCP_TOKEN] = map[env.CALLWRIGHT_MCP_TOKEN] || "default";
  return map;
}
