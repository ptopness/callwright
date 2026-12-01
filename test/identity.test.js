const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");

const packageJson = require("../package.json");
const serverJson = require("../server.json");
const releaseScript = fs.readFileSync("scripts/release.ps1", "utf8");

test("uses the stable topness.com MCP namespace", () => {
  assert.strictEqual(packageJson.mcpName, "com.topness/callwright");
  assert.strictEqual(serverJson.name, "com.topness/callwright");
  assert.strictEqual(packageJson.mcpName, serverJson.name);
});

test("keeps the npm package name unchanged", () => {
  assert.strictEqual(packageJson.name, "callwright");
});

test("points package metadata at the ptopness GitHub repository", () => {
  assert.strictEqual(packageJson.repository.url, "git+https://github.com/ptopness/callwright.git");
  assert.strictEqual(packageJson.homepage, "https://github.com/ptopness/callwright#readme");
  assert.strictEqual(packageJson.bugs.url, "https://github.com/ptopness/callwright/issues");
  assert.strictEqual(packageJson.author, "topness");
});

test("points registry metadata at the ptopness GitHub repository", () => {
  assert.strictEqual(serverJson.repository.url, "https://github.com/ptopness/callwright");
});

test("uses DNS authentication for the topness.com registry namespace", () => {
  assert.match(releaseScript, /MCP_REGISTRY_TOPNESS_PRIVATE_KEY/);
  assert.match(releaseScript, /login dns --domain=topness\.com/);
  assert.doesNotMatch(releaseScript, /login github/);
  assert.doesNotMatch(releaseScript, /topness-msft/i);
});
