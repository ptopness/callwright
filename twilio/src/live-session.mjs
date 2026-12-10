import { TWILIO_AUDIO_FORMAT_FOR_GPT_LIVE } from "twilio-agent-connect";

export function liveSessionConfig(models, instructions, tools, { listenOnly = false } = {}) {
  return {
    model: models.live,
    instructions,
    audio: { format: TWILIO_AUDIO_FORMAT_FOR_GPT_LIVE, output: { voice: models.voice } },
    delegation: {
      type: "responses",
      responses: {
        model: models.delegate,
        tools: listenOnly ? [] : tools.map((tool) => tool.toRealtimeFormat()),
        tool_choice: listenOnly ? "none" : "auto",
      },
    },
  };
}
