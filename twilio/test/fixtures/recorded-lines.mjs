// Public phone lines as heard on real calls in December 2026, one entry per menu.
// `keys` says where each key leads. Without one, a menu plays `plays` times, then goes to `then`.
import { fairmont, objective as peloton, parking } from "./hotels.mjs";
import { tucson, objective as forecastGoal, forecast } from "./tucson.mjs";
import { spokenMenu, libraryAnswer, generalGoal } from "./longmont.mjs";

const xrays = "Learn how an existing patient can request copies of prior X-rays.";
const clinic = {
  main: { text: "Thank you for calling Foot and Ankle Specialists of the Mid-Atlantic, a division of US Foot and Ankle Specialists. If this is a medical emergency, please hang up and dial nine one one. Your call may be monitored or recorded for quality assurance, training, and compliance purposes. To route your call efficiently and to ensure we match you correctly with our specialist, we encourage you to listen to all prompts before selecting an option. If you know your party's extension, please press one. For clinic information including address and fax numbers, please press two. If you are medical professional calling on behalf of a patient, please press three. If you are a new patient, press four. If you are a current or prior patient, press five. For all non-patient inquiries, press six. To repeat this menu, press zero.", keys: { 5: "patient" } },
  patient: { text: "To improve your future call-in experience, please ask our team to update your contact information. To schedule, reschedule, or confirm an appointment, please press three. For RX refills, please press four. For clinical and post-op questions, please press five. For surgery scheduling, please press six. To follow up on orthotics or diabetic shoe orders, please press seven. To make a payment on your bill or questions about a bill, please press eight. For medical records, please press nine. To repeat this menu, press zero. To go to the main menu, press the star key.", keys: { 9: "partner" } },
  partner: { text: "Foot and Ankle Specialists of the Mid-Atlantic has partnered with Medicopy to assist with medical records and form requests. To transfer your call to Medicopy, please press one. To return to the prior menu, please press two or remain on the line.", keys: { 1: "medicopy" }, pause: 8000, plays: 1, then: "patient" },
  medicopy: { text: "Please hold while we transfer your call to Medicopy. Thank you for calling Medicopy. Please listen closely as menu options have changed. Para español, por favor, presione seis. For quality and training purposes, this call will be recorded. If you know your party's three-digit extension, you may dial it now. If you would like to request or check the status of your medical record request, press one. If you would like to submit, make payment for, or check status of your FMLA paperwork or disability form, press two. For our contact information and phone hours, press three. To make a payment on your Medicopy invoice, press four.", keys: { 1: "who" } },
  who: { text: "If you are a patient, healthcare representative, or provider, press one. If you are a third party, press two.", keys: { 1: "steps" }, plays: 2, then: "steps", pause: 5000 },
};
const steps = "Medicopy processes medical records requests on behalf of your healthcare provider. Patients can conveniently request their medical records online at Medicopy dot net forward slash patients, where you will be guided through completing an online authorization form that requires an email address. If you've already submitted a request, you can check its status through our live chat at Medicopy dot net. After this message, you will hear ringing and a team member will assist you shortly. If all agents are helping other callers, you may leave a voicemail after three minutes or connect with us via live chat at Medicopy dot net. Processing may take one to ten business days. Thank you.";

export const lines = [
  { name: "clinic recording", business: "Family Foot & Ankle", goal: xrays, start: "main",
    stages: { ...clinic, steps: { text: steps, plays: 1 } }, want: { keys: /^5911/, answer: /patients/i } },
  { name: "clinic person", business: "Family Foot & Ankle", goal: xrays, start: "main",
    stages: { ...clinic, steps: { text: "Medi-Copy processes medical records requests on behalf of your health care provider. Hi, this is Dina with Medi-Copy. How can I help you?", plays: 1, pause: 15000 } },
    want: { keys: /^5911/, person: true } },
  { name: "weather", business: "National Weather Service Tucson", goal: forecastGoal, start: "main", stages: {
    main: { text: tucson.trim(), keys: { 2: "places" } },
    places: { text: "For the Tucson metro area, press one. For Sierra Vista and Benson, press two. For Nogales and Santa Cruz County, press three. For Sells and Tohono O'odham, press four.", keys: { 1: "forecast" } },
    forecast: { text: forecast, plays: 1 },
  }, want: { keys: /^21$/, answer: /\d/ } },
  { name: "library in Spanish", business: "Longmont Public Library", goal: generalGoal, start: "main", stages: {
    main: { text: spokenMenu, keys: { 1: "info" } }, info: { text: libraryAnswer, plays: 3 },
  }, want: { keys: /^1$/, answer: /Sun|domingo/i } },
  { name: "library hours", business: "Longmont Public Library", goal: "Find the library's recorded location and opening hours.", start: "main", stages: {
    main: { text: spokenMenu, keys: { 1: "info" } }, info: { text: libraryAnswer, plays: 3 },
  }, want: { keys: /^1$/, answer: /Kimbark|9/i } },
  { name: "hotel operator", business: "Fairmont San Francisco", goal: peloton, start: "main", stages: {
    main: { text: fairmont, keys: { 1: "valet", 9: "operator" } },
    valet: { text: parking, plays: 1, then: "main" },
    operator: { text: "Thank you for calling the Fairmont San Francisco, this is Maria. How may I help you?", plays: 1, pause: 15000 },
  }, want: { keys: /^1?9$/, person: true } },
  { name: "person at once", business: "Palace Hotel San Francisco", goal: peloton, start: "main", stages: {
    main: { text: "Good morning, thank you for calling the Palace Hotel, this is Kim. How can I help you?", plays: 1, pause: 15000 },
  }, want: { keys: /^$/, person: true } },
  { name: "recorded hours, no menu", business: "Smith Motors", goal: "Is the parts counter open this Saturday, and until when?", start: "main", stages: {
    main: { text: "Thank you for calling Smith Motors. Our parts counter is open Monday through Friday from seven thirty to six, and Saturday from eight to two. We are closed on Sunday. Please stay on the line and the next available team member will be with you.", plays: 3, pause: 6000 },
  }, want: { keys: /^$/, answer: /2|two/i } },
];
