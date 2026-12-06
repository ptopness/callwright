// Pure helper (no .env loading): callbacks to the outbound caller ID reach the
// inbound agent and are linked to the call, so when a job has no callback
// number, give the business this number. CALLWRIGHT_DEFAULT_CALLBACK=0 turns it off.
export function withDefaultCallback(job, from, env = process.env) {
  if (env.CALLWRIGHT_DEFAULT_CALLBACK === "0" || !from) return job;
  if (job.principal?.anonymous) return job;
  if (job.principal?.callback_number) return job;
  return { ...job, principal: { ...(job.principal || {}), callback_number: from } };
}
