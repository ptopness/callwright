import { defineTool } from "twilio-agent-connect";

export function sendKeypadFrame(socket, streamSid, digits, callback) {
  socket.send(JSON.stringify({ event: "dtmf", streamSid, dtmf: { digits } }), callback);
}

export function createKeypadAction({ send, approvedSequence, getActionId, onRequest }) {
  const handled = new Set();
  let promptOpen = false;

  const tool = defineKeypadTool(
    async ({ keys } = {}) => {
      const id = getActionId();
      if (!id || handled.has(id)) return { status: "duplicate_or_missing_action" };
      handled.add(id);
      onRequest?.(keys);
      if (typeof keys !== "string" || !/^[0-9*#]{1,16}$/.test(keys) ||
          (keys.length > 1 && keys !== approvedSequence)) return { status: "key_sequence_not_authorized" };
      if (!promptOpen) return { status: "wait_for_next_prompt" };
      promptOpen = false;
      await send(keys);
      return { status: "queued", instruction: "Listen for the phone system's next prompt before choosing another action." };
    },
  );

  return {
    tool,
    openPrompt: () => { promptOpen = true; },
    closePrompt: () => { promptOpen = false; },
  };
}

export function defineKeypadTool(implementation) {
  return defineTool(
    "press_keys",
    "Send one key announced for the current goal, or the exact previously authorized digit sequence if the recording asks for it. After using this tool, listen for the next prompt. An announced keypress must be sent using this tool.",
    { type: "object", properties: { keys: { type: "string", description: "DTMF keys using 0-9, * and #. Use just one key for a menu choice." }, prompt_quote: { type: "string", description: "Quote the recording asking for the approved phone number when entering that number." } }, required: ["keys"], additionalProperties: false },
    implementation,
  );
}

// One capability per decision. Classification and route policy stay upstream.
// A successful write still requires a separate provider playback mark.
export function createKeypadSender({ current, automatic, onQueued }) {
  let window;
  let pending;
  let closed = false;
  return {
    open(origin = current()) {
      if (closed || pending) return async () => "stale";
      const token = window = Symbol();
      const { socket, streamSid } = origin ?? {};
      const connected = () => {
        const now = current();
        return !closed && now?.socket === socket && now?.streamSid === streamSid;
      };
      return async (keys, beforeSend) => {
        if (token !== window || !connected()) return "stale";
        if (automatic && (typeof keys !== "string" || !/^[0-9]$/.test(keys))) return "invalid_key";
        if (!streamSid || !socket || socket.readyState !== socket.OPEN) return "socket_unavailable";
        window = undefined;
        const delivery = Promise.withResolvers();
        const available = () => connected() && socket.readyState === socket.OPEN;
        pending = { available, resolve: delivery.resolve };
        try {
          beforeSend?.();
          if (!available()) return "stale";
          try {
            sendKeypadFrame(socket, streamSid, keys, error => delivery.resolve(error ? "send_failed" : "queued"));
          } catch {
            delivery.resolve("send_failed");
          }
          const status = await delivery.promise;
          if (!available()) return "send_unconfirmed";
          if (status === "queued") onQueued?.(socket, streamSid, keys);
          return status;
        } finally {
          pending = undefined;
        }
      };
    },
    get sending() { return pending !== undefined; },
    // A replaced socket may never run its original write callback.
    checkTransport() {
      if (pending && !pending.available()) pending.resolve("send_unconfirmed");
    },
    disconnect() {
      closed = true;
      pending?.resolve("send_unconfirmed");
      return Boolean(pending);
    },
  };
}
