// Pretend time, so a ten-minute call replays in a second or two and always the
// same way. It replaces the global timers and Date until `restore()`.
const real = {
  setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, Date,
  abortTimeout: AbortSignal.timeout,
};

// Lets everything already due run: promises, and callbacks they queue.
const settle = async () => { for (let i = 0; i < 3; i++) await new Promise(resolve => real.setImmediate(resolve)); };

export function installClock(startsAt) {
  let now = startsAt, order = 0;
  const timers = new Set();

  class Timer {
    constructor(run, delay, args, every) {
      Object.assign(this, { run: () => run(...args), every, order: order++, at: now + Math.max(1, Number(delay) || 0) });
      timers.add(this);
    }
    ref() { return this; }
    unref() { return this; }
    hasRef() { return true; }
    refresh() { return this; }
    [Symbol.toPrimitive]() { return this.order; }
  }
  const cancel = timer => { timers.delete(timer); };

  class VirtualDate extends real.Date {
    constructor(...args) { if (args.length) super(...args); else super(now); }
    static now() { return now; }
  }

  Object.assign(globalThis, {
    Date: VirtualDate,
    setTimeout: (run, delay, ...args) => new Timer(run, delay, args),
    setInterval: (run, delay, ...args) => new Timer(run, delay, args, Math.max(1, Number(delay) || 0)),
    clearTimeout: cancel, clearInterval: cancel,
  });
  AbortSignal.timeout = ms => {
    const controller = new AbortController();
    new Timer(() => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), ms, []);
    return controller.signal;
  };

  return {
    now: () => now,
    settle,
    // Runs timers in order until `done()` is true or the time is up.
    async run(done, limitMs) {
      const end = now + limitMs;
      await settle();
      while (!done()) {
        let next;
        for (const timer of timers) if (!next || timer.at < next.at || (timer.at === next.at && timer.order < next.order)) next = timer;
        if (!next || next.at > end) return false;
        now = Math.max(now, next.at);
        if (next.every) { next.at = now + next.every; next.order = order++; } else timers.delete(next);
        next.run();
        await settle();
      }
      return true;
    },
    restore() {
      timers.clear();
      const { abortTimeout, setImmediate: _, ...globals } = real;
      Object.assign(globalThis, globals);
      AbortSignal.timeout = abortTimeout;
    },
  };
}
