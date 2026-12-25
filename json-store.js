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

// Write to a temporary file, then rename, so the old file survives until the new
// one is complete. State can hold personal facts: keep the file's permissions, and
// make new files private.
function atomicWrite(file, content) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  let mode = 0o600;
  try { mode = fs.statSync(file).mode & 0o777; }
  catch (e) { if (e.code !== "ENOENT") throw e; }
  try {
    fs.writeFileSync(tmp, content, { mode });
    fs.chmodSync(tmp, mode);   // the umask can narrow the mode given above
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* nothing to clean up */ }
    if (e.code === "EBUSY" || e.code === "EXDEV") {
      throw new Error(`Could not replace ${file}, which looks like a single-file mount. Mount its directory instead. The file was not changed.`);
    }
    throw e;
  }
}

function writeJson(file, value) { atomicWrite(file, JSON.stringify(value, null, 2) + "\n"); }

module.exports = { readJson, writeJson, atomicWrite };
