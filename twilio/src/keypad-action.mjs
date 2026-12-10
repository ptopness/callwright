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
