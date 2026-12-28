#!/usr/bin/env node
// Holds a deploy until no call is live, because a deploy restarts the app and
// cuts calls off. Usage: node wait-for-calls.mjs <fly app>
// Exits 0 when it is safe to deploy, 1 when a call is still live at the limit
// or the app's state could not be read.
import { execFile } from "node:child_process";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const LIMIT_MS = 30 * 60_000;
// A check that keeps failing is a fault to fix, such as a token that may not run commands.
const MAX_UNKNOWN = 5;
// Each check starts a short process on the small machine that carries the call.
const EVERY_MS = 60_000;

// Runs on the machine. It prints one word:
//   busy / idle  the app's own answer
//   old          a version from before /live-call existed
//   down         nothing is listening, so there is no call to protect
//   unknown      anything else
export const PROBE = `node -e 'fetch("http://127.0.0.1:" + (process.env.PORT || 8080) + "/live-call", { signal: AbortSignal.timeout(5000) })
.then(async (r) => { if (r.status === 404) return "old"; const { live } = await r.json(); return live === true ? "busy" : live === false ? "idle" : "unknown"; })
.catch((e) => e.cause?.code === "ECONNREFUSED" ? "down" : "unknown")
.then((s) => console.log("live_call=" + s))'`.replaceAll("\n", "");

const run = promisify(execFile);
const flyctl = async (...args) => (await run("flyctl", args, { timeout: 60_000 })).stdout;

export async function readState(app, fly = flyctl) {
  const failed = (error) => {
    console.log(`Could not ask the app: ${String(error.stderr || error.message).trim().split("\n")[0]}`);
    return "unknown";
  };
  let machines;
  try { machines = JSON.parse(await fly("machine", "list", "-a", app, "--json")); }
  catch (error) { return failed(error); }
  const states = [];
  for (const { id, state } of machines) {
    if (["stopped", "suspended", "destroyed"].includes(state)) continue;
    try {
      const out = await fly("machine", "exec", id, PROBE, "-a", app, "--timeout", "20");
      states.push(/live_call=(busy|idle|old|down)\b/.exec(out)?.[1] ?? "unknown");
    } catch (error) { states.push(failed(error)); }
  }
  return ["busy", "unknown", "old", "idle"].find((s) => states.includes(s)) ?? "down";
}

export async function waitForCalls({ read, now = Date.now, log = console.log,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  const deadline = now() + LIMIT_MS;
  let unknown = 0;
  for (;;) {
    const state = await read();
    unknown = state === "unknown" ? unknown + 1 : 0;
    if (state !== "busy" && state !== "unknown") {
      log({ idle: "No call is live. Deploying.", old: "::warning::The running version is from before this check and can't report calls. Deploying, as before.",
        down: "The app isn't running, so no call can be live. Deploying." }[state]);
      return true;
    }
    if (unknown >= MAX_UNKNOWN || now() >= deadline) {
      log(`::error::Not deployed: ${state === "busy" ? "a call is still live after 30 minutes" : "could not tell whether a call is live"}. ` +
        "Run the Deploy workflow on main later, or tick \"Deploy even if a call is live\" to cut it off.");
      return false;
    }
    log(state === "busy" ? "A call is live. Checking again in a minute." : "No clear answer. Checking again in a minute.");
    await sleep(Math.min(EVERY_MS, deadline - now()));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const app = process.argv[2];
  if (!app) { console.error("usage: wait-for-calls.mjs <fly app>"); process.exit(2); }
  process.exit(await waitForCalls({ read: () => readState(app) }) ? 0 : 1);
}
