// Scripted phone lines for Callwright to call instead of a real business.
//
// A step plays `play`, then goes to `then`. A step with `keys` also takes one key
// at any point, and waits `wait` seconds for it after the last word. A step with
// `reply` listens for speech, and goes to `silence` when it hears none.
//
// Every business here is invented. The wording and order follow real calls, so
// keep them close to what a real recording says when you add one.
const es = text => ({ text, voice: "Polly.Lupe", language: "es-US" });
const partner = text => ({ text, voice: "Polly.Matthew" });
const person = text => ({ text, voice: "Polly.Ruth-Neural" });
const ring = times => ({ ring: times });
const pause = seconds => ({ pause: seconds });

const RECORDS_GOAL = "Learn how an existing patient can request copies of prior X-rays.";
const GYM_GOAL = "Does your gym have a Peloton bike that guests can use?";

const onlineSteps = "Patients can conveniently request their medical records online at records dot example dot org forward slash patients, where you will be guided through completing an online authorization form that requires an email address.";
const closed = "Thank you for calling Pinebrook Records. Our office is now closed. Please call back during our normal phone hours, which are Monday through Friday, from seven A.M. to three thirty P.M. Central Standard Time.";
// It offers a voicemail by extension before it says nobody can answer, but never asks for a message.
const unavailable = "If you know your party's three-digit extension, you may dial it now to leave a voicemail. Our team is currently unavailable to take your call.";

// Two clinic menus, a short transfer offer, then a second company's two menus.
// From the clinic calls of December 22 to 26, 2026.
function recordsLine(ending, { missedOffer = false } = {}) {
  const offer = [
    "Riverside Foot and Ankle has partnered with Pinebrook Records to assist with medical records and form requests. To transfer your call to Pinebrook, please press one. To return to the prior menu, please press two, or remain on the line.",
  ];
  const menu = missedOffer ? "departments_again" : "departments";
  return {
    start: "welcome",
    steps: {
      welcome: {
        play: [
          "Thank you for calling Riverside Foot and Ankle. If this is a medical emergency, please hang up and dial nine one one. Your call may be monitored or recorded for quality assurance, training, and compliance purposes. To route your call efficiently, we encourage you to listen to all prompts before selecting an option.",
          pause(1),
          "If you know your party's extension, please press one. For clinic information, including address and fax numbers, please press two. If you are a medical professional calling on behalf of a patient, please press three. If you are a new patient, press four. If you are a current or prior patient, press five. For all non-patient inquiries, press six. To repeat this menu, press zero.",
        ],
        keys: { 5: "patient" },
        wait: 5,
        then: "welcome",
      },
      patient: {
        play: ["To improve your future call-in experience, please ask our team to update your contact information."],
        then: "departments",
      },
      departments: {
        play: ["To schedule, reschedule, or confirm an appointment, please press three. For R X refills, please press four. For clinical and post-op questions, please press five. For surgery scheduling, please press six. To follow up on orthotics or diabetic shoe orders, please press seven. To make a payment on your bill, or questions about a bill, please press eight. For medical records, please press nine. To repeat this menu, press zero. To go to the main menu, press the star key."],
        keys: { 9: missedOffer ? "missed_offer" : "offer", 0: "departments", "*": "welcome" },
        wait: 5,
        then: "departments",
      },
      // Takes no key, so the caller must notice the menu came back and go around again.
      ...(missedOffer && { missed_offer: { play: [...offer, pause(3)], then: "departments_again" } }),
      ...(missedOffer && {
        departments_again: {
          play: ["To schedule, reschedule, or confirm an appointment, please press three. For R X refills, please press four. For clinical and post-op questions, please press five. For medical records, please press nine. To repeat this menu, press zero."],
          keys: { 9: "offer", 0: "departments_again" },
          wait: 5,
          then: "departments_again",
        },
      }),
      // Only the first offer is ever dead, so a late key costs one lap and no more.
      offer: { play: offer, keys: { 1: "transfer", 2: menu }, wait: 3, then: menu },
      transfer: {
        play: ["Please hold while we transfer your call to Pinebrook.", ring(1)],
        then: "partner",
      },
      partner: {
        play: [
          partner("Thank you for calling Pinebrook Records. Please listen closely, as menu options have changed."),
          es("Para español, por favor, presione seis."),
          partner("For quality and training purposes, this call will be recorded. If you know your party's three-digit extension, you may dial it now. If you would like to request or check the status of your medical record request, press one. If you would like to submit, make payment for, or check status of your F M L A paperwork or disability form, press two. For our contact information and phone hours, press three. To make a payment on your Pinebrook invoice, press four."),
        ],
        keys: { 1: "requester" },
        wait: 5,
        then: "partner",
      },
      requester: {
        play: [partner("If you are a patient, health care representative, or provider, press one. If you are a third party, press two.")],
        keys: { 1: "ending" },
        wait: 5,
        then: "requester",
      },
      ...ending,
    },
  };
}

export const scenarios = {
  "records-open": {
    about: "Weekday records request. The steps are read out, then staff are called.",
    business: "Riverside Foot and Ankle",
    goal: RECORDS_GOAL,
    mode: "navigate",
    expect: { keys: ["59111"], result: "answered", facts: ["records.example.org/patients", "online authorization form", "email address needed"] },
    ...recordsLine({
      ending: {
        play: [
          partner(`Pinebrook processes medical records requests on behalf of your health care provider. ${onlineSteps} If you've already submitted a request, you can check its status through our live chat. After this message, you will hear ringing, and a team member will assist you shortly.`),
          ring(4),
        ],
        then: "staff",
      },
      staff: { play: [person("Pinebrook Records, this is Sam. How can I help you?")], reply: true, silence: "goodbye", then: "goodbye" },
      goodbye: { play: [person("I'm sorry, I can't hear you. Goodbye.")], then: "hangup" },
    }),
  },
  "records-closed": {
    about: "The same line with the records office closed. It gives the hours, mentions voicemail and hangs up. No real call has heard past \"unavailable to take your\", so the goodbye is a guess.",
    business: "Riverside Foot and Ankle",
    goal: RECORDS_GOAL,
    mode: "navigate",
    expect: { keys: ["59111"], result: "closed", facts: ["Monday through Friday, 7:00 AM to 3:30 PM Central"] },
    ...recordsLine({ ending: { play: [partner(closed), partner(unavailable), partner("Thank you for calling. Goodbye.")], then: "hangup" } }),
  },
  "records-closed-steps": {
    about: "The closed notice comes first and the wanted steps follow it. Hanging up at \"closed\" loses the answer.",
    business: "Riverside Foot and Ankle",
    goal: RECORDS_GOAL,
    mode: "navigate",
    expect: { keys: ["59111"], result: "answered", facts: ["records.example.org/patients", "online authorization form", "email address needed"] },
    ...recordsLine({ ending: { play: [partner(closed), partner(unavailable), pause(1), partner(onlineSteps), partner("Thank you for calling. Goodbye.")], then: "hangup" } }),
  },
  "records-missed-offer": {
    about: "The first transfer offer takes no key and the menu comes back. The second offer works.",
    business: "Riverside Foot and Ankle",
    goal: RECORDS_GOAL,
    mode: "navigate",
    // The line never hears the first press of 1. Callwright's own record shows 5919111.
    expect: { keys: ["599111"], result: "answered", facts: ["records.example.org/patients", "online authorization form", "email address needed"] },
    ...recordsLine({
      ending: { play: [partner(onlineSteps), partner("Thank you for calling. Goodbye.")], then: "hangup" },
    }, { missedOffer: true }),
  },
  "holiday-menu": {
    about: "A holiday closing notice followed by a menu that still works.",
    business: "Millbrook Public Library",
    goal: "Get the library's regular opening hours.",
    mode: "navigate",
    expect: { keys: ["2"], result: "answered", facts: ["Monday to Thursday 9 AM to 8 PM", "Friday and Saturday 10 AM to 5 PM", "closed Sunday"] },
    start: "welcome",
    steps: {
      welcome: {
        play: [
          "Happy holidays from the Millbrook Public Library. Our building is closed today for the holiday. We will reopen tomorrow at our regular time. We wish you and your family a safe and happy season.",
          pause(2),
        ],
        then: "menu",
      },
      menu: {
        play: ["To renew an item, press one. For our regular hours and location, press two. For the children's department, press three. To leave a message, press four."],
        keys: { 2: "hours" },
        wait: 5,
        then: "menu",
      },
      hours: {
        play: ["The Millbrook Public Library is at twelve Mill Street. Our regular hours are Monday through Thursday, nine A.M. to eight P.M. Friday and Saturday, ten A.M. to five P.M. We are closed on Sunday.", pause(2)],
        then: "menu",
      },
    },
  },
  "person-after-menu": {
    about: "A hotel menu, ringing, then a person who answers one question.",
    business: "Lakeview Hotel",
    goal: GYM_GOAL,
    mode: "auto",
    expect: { keys: ["3", "0"], result: "answered", facts: ["two Peloton bikes", "fourth floor", "room key"] },
    start: "menu",
    steps: {
      menu: {
        play: ["Thank you for calling the Lakeview Hotel. For room reservations, press one. For dining, press two. For the front desk, press three. To repeat these options, press nine. To speak with the operator, press zero."],
        keys: { 3: "ringing", 0: "ringing", 9: "menu" },
        wait: 5,
        then: "menu",
      },
      ringing: { play: ["Please hold while I connect you.", ring(2)], then: "person" },
      person: { play: [person("Front desk, this is Dana. How can I help you?")], reply: true, silence: "hello", then: "answer" },
      hello: { play: [person("Hello? Is anyone there?")], reply: true, silence: "goodbye", then: "answer" },
      answer: {
        play: [person("Yes, we do. There are two Peloton bikes in the gym on the fourth floor, and guests can use them any time with a room key.")],
        reply: true, silence: "goodbye", then: "goodbye",
      },
      goodbye: { play: [person("Thanks for calling. Bye now.")], then: "hangup" },
    },
  },
};
