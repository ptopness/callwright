const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { readJson, writeJson } = require("../json-store.js");

test("a missing file is empty, a damaged file is an error, and writes leave no temp file", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cw-json-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "config.json");
  assert.deepEqual(readJson(file, {}), {});
  writeJson(file, { a: 1 });
  assert.deepEqual(readJson(file, {}), { a: 1 });
  assert.deepEqual(fs.readdirSync(dir), ["config.json"]);
  fs.writeFileSync(file, '{"a": ');
  assert.throws(() => readJson(file, {}), /not valid JSON/);
  assert.equal(fs.readFileSync(file, "utf8"), '{"a": ');
});
