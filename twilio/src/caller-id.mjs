import { isCanonicalE164, servedPhoneNumbers } from "./sms-allowlist.mjs";

export function callerIdConfig(env = process.env) {
  const { numbers: callerIdOptions } = servedPhoneNumbers(env);
  const twilio = { callerIdOptions, callFrom: env.TWILIO_PHONE_NUMBER };
  if (env.TWILIO_CALL_FROM === undefined) return twilio;

  return { ...twilio, callFrom: resolveCallerId(twilio, env.TWILIO_CALL_FROM, "TWILIO_CALL_FROM") };
}

export function resolveCallerId(twilio = {}, fromNumber, field = "from_number") {
  if (fromNumber === undefined) return twilio.callFrom;
  if (typeof fromNumber !== "string" || fromNumber !== fromNumber.trim() || !isCanonicalE164(fromNumber)) {
    throw new Error(`${field} must be an E.164 number (e.g. +15555550199).`);
  }
  if (!twilio.callerIdOptions?.includes(fromNumber)) {
    throw new Error(`${field} must be a served number configured in TWILIO_PHONE_NUMBER, TWILIO_PHONE_NUMBERS, or TWILIO_EXTRA_NUMBERS.`);
  }
  return fromNumber;
}
