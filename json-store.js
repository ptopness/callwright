// callwright: shared JSON state IO.
//
// A missing file is empty state. A file that exists but cannot be read or
// parsed is an error: treating it as empty would let the next save replace the
// user's setup with nothing.

const fs = require("fs");

function readJson(file, fallback) {
  let raw;
  try { raw = fs.readFileSync(file, "utf8"); }
  catch (e) {
    if (e.code === "ENOENT") return fallback;
    throw new Error(`Could not read ${file}: ${e.message}`);
  }
  try { return JSON.parse(raw); }
  catch (e) { throw new Error(`${file} is not valid JSON (${e.message}). Repair or restore it; it was not overwritten.`); }
}

// Write to a temporary file, then rename, so a crash cannot leave half a file.
function atomicWrite(file, content) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* nothing to clean up */ }
    // A file that is itself a mount point cannot be renamed over.
    if (e.code !== "EBUSY" && e.code !== "EXDEV") throw e;
    fs.writeFileSync(file, content);
  }
}

function writeJson(file, value) { atomicWrite(file, JSON.stringify(value, null, 2) + "\n"); }

module.exports = { readJson, writeJson, atomicWrite };
