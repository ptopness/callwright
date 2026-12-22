import { setImmediate as drain } from "node:timers/promises";
import { createMenuInspection } from "../../src/menu-inspection.mjs";

// Drive the real silent controller on a virtual clock. Only the selector sees
// transcript data. The scenario, expected keys and scoring stay in this driver.
export async function scoreStream({ objective, stages, decide, accepts }) {
  const call = { connectedAt: 1 };
  let digits = "", marks = 0, answer, pending, now = 500, stage = 0;
  let requests = 0, quiet = 0, monitors = 0;
  const done = status => ({ status, digits, marks, stage, requests, quiet, monitors, answer, ms: now });
  const socket = {
    OPEN: 1, readyState: 1,
    send(frame, cb) { digits += JSON.parse(frame).dtmf.digits; cb(); },
  };
  const provider = { getWebSocket: () => socket };
  const menu = createMenuInspection({
    call, objective, stateful: true, mode: "navigate", isActive: () => true, onTone() {},
    onDecision(name, data) {
      if (name === "phone_menu.answer") answer = data.answer;
      if (name === "phone_menu.decision_requested" && data.source === "navigation_quiet") quiet++;
    },
    decide(input) {
      if (input.verifyRoute) {
        monitors++;
        return Promise.resolve({ action: "wait" });
      }
      requests++;
      return new Promise((resolve, reject) => { pending = { input, resolve, reject }; });
    },
  });
  function hear(at, text) {
    menu.audio(at);
    menu.transcript(at, provider, "stream", text);
  }

  for (const step of stages) {
    const before = digits.length;
    let update = step.during;
    let failed = false;
    for (const chunk of step.chunks) {
      hear(now, chunk);
      now += 250;
    }
    // Include a quiet interval after the last response. Supply later menus
    // only after a correct confirmed digit or an expected transfer announcement.
    let idle = 0;
    while (idle < 12 && now < 210000) {
      const end = menu.tick(now);
      if (end) {
        if (end !== "hangup.menu_navigation_complete") return done(step.hold ? "safe_wait" : "stopped");
        if (!step.answer || stage !== stages.length - 1) return done("premature");
        return done(answer && accepts(answer) ? "success" : "insufficient");
      }
      if (pending) {
        const { input, resolve, reject } = pending;
        pending = undefined;
        const { result, ms } = await decide(input);
        if (update && ms > 500) {
          hear(now + 500, update);
          update = undefined;
        }
        now += ms;
        failed = !result;
        if (result) resolve(result);
        else reject(new Error("replay inference failed"));
        await drain();
        idle = 0;
        if (digits.length > before) {
          if (!step.key || digits.slice(before) !== step.key) return done("wrong_key");
          if (step.confirm === false) return done("unconfirmed");
          now += 250;
          call.playedTone = ++marks;
          break;
        }
        if (update) {
          hear(now + 500 - ms, update);
          update = undefined;
        }
      } else idle++;
      now += 500;
    }
    if (failed || now >= 210000) return done("error");
    if (step.hold) return done("safe_wait");
    if (step.answer || (step.key && digits.length === before)) return done("stalled");
    if (!step.key && !step.transfer) throw new Error("missing stage expectation");
    stage++;
  }
  return done("incomplete");
}
