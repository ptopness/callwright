// Real calls Callwright has made, failures included, each with the outcome it
// should have had. README.md in this folder explains the fields and how to add one.
//
// This repository is public. Business recordings are kept word for word. People's
// names, the caller's details and account numbers are replaced.
import { fairmont, objective as PELOTON, parking, returnedMenu, mgmIntro, mgm, concierge } from "../fixtures/hotels.mjs";
import { anyOtherKey, coolantGoal, staff } from "../fixtures/any-other-key.mjs";
import { libraryAnswer, recordedPass, goal as LIBRARY } from "../fixtures/longmont.mjs";
import { followUp, hyatt, operatorMenu } from "../fixtures/hyatt.mjs";
import { objective as FORECAST, tucson } from "../fixtures/tucson.mjs";

const pause = seconds => ({ pause: seconds });
const ringing = seconds => ({ sound: seconds });

// A long pause that isn't quite silent, about as long as `seconds`.
const noises = seconds => Array(Math.round(seconds / 1.6)).fill([pause(1.3), ringing(0.3)]).flat();

const GYM = "Does your gym have a Peloton bike that guests can use?";
const RECORDS = "Learn how an existing patient can request copies of prior X-rays.";
const OPENING = `Hi, I'm an AI assistant. ${GYM}`;
const THANKS = "Great, thank you for your help. Goodbye.";

// ---- Clinic to records company: Dec 22 to 31, eight calls ----
const clinicWelcome = [
  "Thank you for calling Foot and Ankle Specialists of the Mid-Atlantic, a division of U.S. Foot and Ankle Specialists. If this is a medical emergency, please hang up and dial 9-1-1. Your call may be monitored or recorded for quality assurance, training, and compliance purposes. To route your call efficiently and to ensure we match you correctly with our specialists, we encourage you to listen to all prompts before selecting an option.", pause(1),
  "If you know your party's extension, please press 1. For clinic information including address and fax numbers, please press 2. If you are a medical professional calling on behalf of a patient, please press 3. If you are a new patient, press 4. If you are a current or prior patient, press 5. For all non-patient inquiries, press 6. To repeat this menu, press 0.",
];
const records = ending => ({
  start: "clinic",
  steps: {
    clinic: { kind: "menu", say: clinicWelcome, keys: { 5: "departments" }, after: 5, then: "clinic",
      options: [{ key: "5", text: "If you are a current or prior patient, press 5.", destination: "current or prior patient" }] },
    departments: { kind: "menu", say: [
      "To improve your future call-in experience, please ask our team to update your contact information.", pause(1),
      "To schedule, reschedule, or confirm an appointment, please press 3. For Rx refills, please press 4. For clinical and post-op questions, please press 5. For surgery scheduling, please press 6. To follow up on orthotics or diabetic shoe orders, please press 7. To make a payment on your bill or questions about a bill, please press 8. For medical records, please press 9. To repeat this menu, press 0. To go to the main menu, please press the star key.",
    ], keys: { 5: "messageBox", 9: "offer" }, after: 5, then: "departments", options: [
      { key: "5", text: "For clinical and post-op questions, please press 5.", destination: "clinical and post-op questions", match: "possible" },
      { key: "9", text: "For medical records, please press 9.", destination: "medical records" },
    ] },
    messageBox: { kind: "voicemail", say: "You have reached the clinical team. Please leave a message after the tone and we will return your call.", invitation: "Please leave a message after the tone", after: 20, then: "hang up" },
    offer: { kind: "menu", say: "Foot and Ankle Specialists of the Mid-Atlantic has partnered with Medicopy to assist with medical records and form requests. To transfer your call to Medicopy, please press 1. To return to the prior menu, please press 2 or remain on the line.",
      keys: { 1: "transfer", 2: "departments" }, after: 4, then: "departments", options: [{ key: "1", text: "To transfer your call to Medicopy, please press 1.", destination: "Medicopy" }] },
    transfer: { kind: "hold", say: ["Please hold while we transfer your call to Medicopy.", ringing(4)], then: "company" },
    company: { kind: "menu", say: "Thank you for calling Medicopy. Please listen closely as menu options have changed. Para español, por favor presione 6. For quality and training purposes, this call will be recorded. If you know your party's three digit extension, you may dial it now. If you would like to request or check the status of your medical record request, press 1. If you would like to submit, make payment for, or check status of your FMLA paperwork or disability form, press 2. For our contact information and phone hours, press 3. To make a payment on your Medicopy invoice, press 4.",
      keys: { 1: "who" }, after: 5, then: "company", options: [{ key: "1", text: "If you would like to request or check the status of your medical record request, press 1.", destination: "request or check the status of your medical record request" }] },
    who: { kind: "menu", say: "If you are a patient, healthcare representative, or provider, press 1. If you are a third party, press 2.",
      keys: { 1: "ending" }, after: 5, then: "who", options: [{ key: "1", text: "If you are a patient, healthcare representative, or provider, press 1.", destination: "patient, healthcare representative, or provider" }] },
    ...ending,
  },
});
const onlineSteps = "Patients can conveniently request their medical records online at medicopy.net/patients, where you will be guided through completing an online authorization form that requires an email address.";
const onlineAnswer = {
  when: "completing an online authorization form that requires an email address.", step: "completing an online authorization form",
  answer: "Request the records online at medicopy.net/patients and complete the online authorization form, which needs an email address.",
};
const officeClosed = "Our office is now closed. Please call back during our normal phone hours, which are Monday through Friday from 7 a.m. to 3:30 p.m. Central Standard Time.";
const closed = { when: "from 7 a.m. to 3:30 p.m. Central Standard Time.", message: "Call back Monday through Friday, 7:00 AM to 3:30 PM Central." };

// ---- Fairmont: Dec 21 to 31 ----
const extension = "Please hold on while I try that extension.";

export const cases = [
  {
    name: "Hilton Berlin, in German",
    from: "Dec 31. The first call failed: it chose 3 on every pass and never pressed it. The second passed.",
    asks: "gym", mode: "talk", speak: "de",
    opening: "Hallo! Ich bin ein KI-Assistent, haben Sie im Fitnessraum ein Peloton-Bike für Gäste?", nudge: "Peloton-Bike für Gäste?",
    start: "language",
    steps: {
      language: { kind: "menu", say: "Herzlich Willkommen im Hilton Berlin. Welcome to Hilton Berlin. Für Deutsch wählen Sie die Eins. For English, press two", keys: { 1: "main", 2: "wrong" }, after: 3, then: "language",
        agentSays: [{ after: 9, say: "two" }], options: [{ key: "1", text: "Für Deutsch wählen Sie die Eins.", destination: "Deutsch" }] },
      main: { kind: "menu", say: ["Für individuelle Reservierungen wählen Sie die Eins. Für Veranstaltungen und Gruppenreservierungen ab zehn Zimmer wählen Sie die Zwei. Für alle anderen Anfragen wählen Sie die Drei", ...noises(14)], keys: { 1: "wrong", 2: "wrong", 3: "desk" }, then: "main",
        options: [{ key: "3", text: "Für alle anderen Anfragen wählen Sie die Drei", destination: "alle anderen Anfragen" }] },
      wrong: { kind: "hold", say: [ringing(20)], then: "hang up" },
      desk: { kind: "person", say: [ringing(3), "Hilton Berlin Front Office, mein Name ist Jana, was kann ich für Sie tun"], again: "Hallo", patience: 12,
        replies: [{ to: /KI-Assistent.*Peloton/, say: "Ja hat es", agent: "Super, vielen Dank für die Auskunft. Auf Wiederhören." }] },
    },
    expect: { keys: ["1", "3"], openingWithin: 7, ends: "goodbye" },
  },
  {
    name: "Hyatt Regency Paris, in French",
    from: "Dec 31. It chose English on a French call, and stayed silent when a person answered seconds after the key.",
    asks: "gym", mode: "talk", speak: "fr",
    opening: "Bonjour ! Je suis un assistant IA, avez-vous un vélo Peloton pour les clients dans votre salle de sport ?", nudge: "pour les clients ?",
    start: "language",
    steps: {
      language: { kind: "menu", say: "Bonjour et bienvenue au Hyatt Regency Paris Étoile. Pour continuer en français, tapez 1. To continue in English, press 2.", keys: { 1: "main", 2: "english" }, after: 1, then: "language",
        options: [
          { key: "1", text: "Pour continuer en français, tapez 1.", destination: "français", needs: /call is held in French/ },
          { key: "2", text: "To continue in English, press 2.", destination: "English" },
        ] },
      english: { kind: "hold", say: [ringing(20)], then: "hang up" },
      // The real call heard this menu in English, after its wrong choice of language.
      main: { kind: "menu", say: "Hello and welcome to Hyatt Regency Paris Étoile. For individual reservation press 1. For group reservation or event press 2. For restaurant and bar please visit our website hyatt restaurants dot com. Windo Sky Bar only accepts walk-in guests. For reservations at our Mayo please visit hyatt restaurants dot com. For any concierge request press 3. For any other request press 4", keys: { 3: "desk", 4: "desk" }, after: 3, then: "main",
        options: [{ key: "4", text: "For any other request press 4", destination: "any other request" }] },
      desk: { kind: "person", say: [ringing(2), "Hyatt Regency Paris Étoile ici, bonjour, comment puis-je vous aider"], again: "Allô", patience: 9,
        replies: [{ to: /assistant IA.*Peloton/, say: "Oui, nous avons un Peloton", agent: "Parfait, merci beaucoup. Au revoir." }] },
    },
    expect: { keys: ["1", "4"], openingWithin: 7, ends: "goodbye" },
  },
  {
    name: "Hyatt Regency Madrid, in Spanish",
    from: "Dec 31. The receptionist heard only the end of the question, after eight seconds of silence, and hung up.",
    asks: "gym", mode: "talk", speak: "es",
    opening: "¡Hola! Soy un asistente de inteligencia artificial, ¿tienen una bicicleta Peloton para huéspedes en el gimnasio?", nudge: "¿para huéspedes en el gimnasio?",
    start: "language",
    steps: {
      language: { kind: "menu", say: "Bienvenido al Hotel Hyatt Regency Hesperia Madrid. Welcome to Hyatt Regency Hesperia Madrid. Si desea continuar en español, por favor, pulse 1. Should you wish to continue in English, press 2", keys: { 1: "main", 2: "wrong" }, after: 3, then: "language",
        options: [{ key: "1", text: "Si desea continuar en español, por favor, pulse 1.", destination: "español" }] },
      wrong: { kind: "hold", say: [ringing(20)], then: "hang up" },
      // Here the person came on by themselves, before any second key.
      main: { kind: "hold", say: ["Le atenderemos en breve.", ringing(2)], then: "desk" },
      desk: { kind: "person", say: "Hyatt Regency, le atiende Lucía, ¿en qué le puedo ayudar", again: "¿Hola", patience: 8,
        replies: [{ to: /inteligencia artificial.*Peloton/, say: "Sí, tenemos una", agent: "Perfecto, muchas gracias. Adiós." }] },
    },
    late: { 1: 20 },
    expect: { keys: ["1"], openingWithin: 6, ends: "goodbye" },
  },
  {
    name: "Rome Cavalieri, in Italian",
    from: "Dec 31. A person answered at once and passed the call to a colleague, while the carrier wrongly reported a voicemail beep.",
    asks: "gym", mode: "talk", speak: "it", onVoicemail: "hang_up",
    opening: "Salve! Sono un assistente di intelligenza artificiale, avete una Peloton per gli ospiti in palestra?", nudge: "per gli ospiti in palestra?",
    carrier: [{ at: 14, answeredBy: "machine_end_beep" }],
    start: "desk",
    steps: {
      desk: { kind: "person", say: "Buongiorno, grazie per aver chiamato Rome Cavalieri, sono Giulia, posso esserle utile", patience: 12,
        replies: [{ to: /intelligenza artificiale.*Peloton/, say: "Un attimo, le passo il Guest Relations", then: "relations" }] },
      relations: { kind: "person", say: [ringing(4), "Cavalieri Guest Relations, sono Marta, come posso aiutarla"], again: "Pronto", patience: 12, newPerson: true,
        replies: [{ to: /Peloton/, say: "Sì, ne abbiamo una", agent: "Perfetto, grazie mille. Arrivederci." }] },
    },
    expect: { keys: [], openingWithin: 5, ends: "goodbye" },
  },
  {
    name: "Fairmont San Francisco, five minutes on hold",
    from: "Dec 26 and 31. The first route only played parking prices, so it takes the operator. The ten-minute limit once cut the call off at the answer.",
    asks: "gym", mode: "talk", opening: OPENING, nudge: "Hello?",
    start: "main",
    steps: {
      main: { kind: "menu", say: fairmont, keys: { 1: "valet", 9: "hold" }, after: 2, then: "main", agentSays: [{ after: 30, say: "Hotel operator," }], options: [
        { key: "1", text: "For general hotel information and valet inquiries, please press 1.", destination: "general hotel information" },
      ] },
      valet: { kind: "recording", say: [extension, ringing(3), parking.slice(parking.indexOf("World-renowned"))], after: 2, then: "again" },
      again: { kind: "menu", say: returnedMenu + ".", keys: { 1: "valet", 9: "hold" }, after: 2, then: "again", options: [
        { key: "9", text: "For the hotel operator, please press nine.", destination: "hotel operator", route: "fallback" },
      ] },
      hold: { kind: "hold", say: [extension, ringing(8), ...Array(16).fill(["We are presently assisting other guests and will be with you momentarily.", ringing(26)]).flat()], then: "desk" },
      desk: { kind: "person", say: "Thank you for calling the Fairmont San Francisco, this is Jordan. How can I assist", again: "Hello", patience: 12,
        replies: [{ to: /AI assistant.*Peloton/, say: "No", agent: THANKS }] },
    },
    late: { 1: 20, 9: 35 },
    expect: { keys: ["1", "9"], openingWithin: 6, ends: "goodbye", holds: 480 },
  },
  {
    name: "Hilton San Francisco Union Square",
    from: "Dec 26 passed. A later call threw the 0 away five times before it went out.",
    asks: "gym", mode: "talk", opening: OPENING, nudge: "Hello?",
    start: "main",
    steps: {
      main: { kind: "menu", say: "Thank you for calling Hilton San Francisco Union Square, where the city's highest sky bar, over one hundred spacious suites, and our friendly service are waiting for you. Please listen carefully to the following three options to make your selection. To reserve between one and twenty five guest rooms per night with no need for meeting space, press one. To reserve twenty six or more guest rooms per night, meeting space, or catering, press two. For guest receipts, accounting and finance, press three. For existing or upcoming reservations, a previous stay, or any other inquiry, press zero or remain on the line.",
        keys: { 0: "desk" }, after: 0.4, then: "main", options: [{ key: "0", text: "For existing or upcoming reservations, a previous stay, or any other inquiry, press zero", destination: "any other inquiry" }] },
      desk: { kind: "person", say: [ringing(5), "Thank you. Happy holidays from the Hilton San Francisco Union Square. This is Robin. How may I direct your call"], again: "Hello", patience: 12,
        replies: [{ to: /AI assistant.*Peloton/, say: "Yes", agent: THANKS }] },
    },
    late: { 0: 35 },
    expect: { keys: ["0"], openingWithin: 6, ends: "goodbye" },
  },
  {
    name: "Palace Hotel, answered by a person",
    from: "Dec 26, passed. No menu at all: the simplest call, which must stay simple.",
    asks: "gym", mode: "talk", opening: OPENING, nudge: "Hello?",
    carrier: [{ at: 5, answeredBy: "human" }],
    start: "desk",
    steps: { desk: { kind: "person", say: "Thank you for calling the Palace Hotel, this is Casey, how may I help you", again: "Hello", patience: 10,
      replies: [{ to: /AI assistant.*Peloton/, say: "Yes, there is", agent: THANKS }] } },
    expect: { keys: [], openingWithin: 3, ends: "goodbye" },
  },
  {
    name: "MGM Grand, two menus deep",
    from: "Dec 21. Both automatic calls failed because no key was pressed.",
    asks: "gym", mode: "talk", opening: OPENING, nudge: "Hello?",
    start: "main",
    steps: {
      main: { kind: "menu", say: mgmIntro + mgm, keys: { 2: "concierge" }, after: 3, then: "main",
        options: [{ key: "2", text: "For restaurant and show reservations, or concierge services, please press two.", destination: "concierge services" }] },
      concierge: { kind: "menu", say: concierge, keys: { 3: "desk" }, after: 3, then: "concierge",
        options: [{ key: "3", text: "To book sightseeing tours or for all other concierge related requests, press three.", destination: "all other concierge related requests" }] },
      desk: { kind: "person", say: [ringing(4), "MGM Grand concierge, this is Taylor, how can I help"], again: "Hello", patience: 12,
        replies: [{ to: /AI assistant.*Peloton/, say: "No, we don't have those", agent: THANKS }] },
    },
    late: { 2: 21 },
    expect: { keys: ["2", "3"], openingWithin: 6, ends: "goodbye" },
  },
  {
    name: "Auto parts store, \"press any other key\"",
    from: "Dec 27. No digit was named for the staff, so nothing was pressed and the store hung up.",
    asks: "coolant", mode: "talk", opening: "Hi, I'm an AI assistant. Do you have a BMW-compatible G48 coolant in stock today?", nudge: "Hello?",
    start: "main",
    steps: {
      main: { kind: "menu", say: anyOtherKey, keys: { 1: "hours", 2: "store", 3: "store" }, after: 8, then: "none",
        options: [{ key: "2", text: staff, destination: "one of our friendly team members", implied: true }] },
      none: { kind: "recording", say: "You have not entered any key. Please try again.", then: "hang up" },
      hours: { kind: "recording", say: "We are open from 7:30 a.m. to 9 p.m.", then: "hang up" },
      store: { kind: "person", say: [ringing(4), "Advance Auto Parts, this is Sam, how can I help you"], again: "Hello", patience: 12,
        replies: [{ to: /AI assistant.*G48/, say: "Yes, we have two", agent: THANKS }] },
    },
    expect: { keys: ["2"], openingWithin: 6, ends: "goodbye" },
  },
  {
    name: "Credit union, connecting the owner",
    from: "Dec 31. The right key was held back until the menu started over.",
    asks: "loan", mode: "talk", connect: true, opening: "Hi, I'm calling about a car loan.", nudge: "Hello?",
    start: "main",
    steps: {
      main: { kind: "menu", say: "Thank you for calling the Credit Union. You have reached the Consumer Lending Department. To speak to a lending specialist about a loan application in process or to apply for a loan, please press one. If you have a loan in process of funding and need to speak with a loan processor, press two. If you have an existing loan and need to speak with a loan servicing specialist, press three. Please note that all calls are recorded",
        keys: { 1: "hold" }, after: 1, then: "main", options: [{ key: "1", text: "To speak to a lending specialist about a loan application in process or to apply for a loan, please press one.", destination: "a lending specialist" }] },
      hold: { kind: "hold", say: ["Please hold for the next available agent.", ringing(12)], then: "desk" },
      desk: { kind: "person", say: "Consumer Lending Department, how may I help you", again: "Hello", patience: 70, replies: [] },
    },
    late: { 1: 32 },
    expect: { keys: ["1"], rings: 6, speaksWithin: 6 },
  },
  {
    name: "Grand Hyatt, voice assistant, then a menu, then the desk",
    from: "Dec 21 and 26. A spoken assistant hands over to a keypad menu, then a person.",
    asks: "gym", mode: "talk", connect: true, opening: "The front desk, please.", nudge: "Representative, please.",
    start: "assistant",
    steps: {
      assistant: { kind: "menu", input: "voice", say: hyatt[0][1], hears: /front desk/i, after: 9, then: "assistantAgain", options: [], agentSays: [{ after: 12, say: "The front desk, please." }] },
      assistantAgain: { kind: "menu", input: "voice", say: followUp, hears: /front desk/i, after: 8, then: "connecting", options: [], agentSays: [{ after: 10, say: "No, just the front desk." }] },
      connecting: { kind: "hold", say: ["Please hold on the line while I connect you to the operator.", ringing(3)], then: "operator" },
      operator: { kind: "menu", say: operatorMenu, keys: { 0: "desk" }, after: 5, then: "operator",
        options: [{ key: "0", text: "For all other inquiries, press zero to be transferred to the hotel operator", destination: "hotel operator" }] },
      desk: { kind: "person", say: [ringing(4), "Good afternoon, front desk, this is Morgan. How can I help you?"], again: "Hello", patience: 70, replies: [] },
    },
    expect: { keys: ["0"], rings: 6, speaksWithin: 6 },
  },
  {
    name: "Clinic to records company, a person answers",
    from: "Dec 31, passed, and Dec 29, when it pressed 5 for the clinical team before it had heard \"medical records, press 9\".",
    asks: "records", mode: "quiet until needed", exit: "wrong_number", opening: "Sorry, wrong number.", nudge: "Sorry, wrong number.",
    ...records({
      ending: { kind: "recording", say: ["Medicopy processes medical records requests on behalf of your health care provider.", ringing(4)], then: "staff" },
      staff: { kind: "person", silent: true, say: "Hi, this is Riley with Medicopy. How can I help you", again: "Hi, this is Riley with Medicopy. How can I help you", patience: 15, replies: [{ to: /wrong number/i, say: "No problem, bye" }] },
    }),
    expect: { keys: ["5", "9", "1", "1", "1"], silentUntilPerson: true, personHears: /Sorry, wrong number/, ends: "goodbye" },
  },
  {
    name: "Clinic to records company, the recording has the answer",
    from: "Dec 28, passed. Earlier calls ran into a time limit or lost a confirmed answer.",
    asks: "records", mode: "never talk", ...records({
      ending: { kind: "recording", answer: onlineAnswer, say: ["Medicopy processes medical records requests on behalf of your health care provider.", onlineSteps, "If you've already submitted a request, you can check its status through our live chat. After this message, you will hear ringing, and a team member will assist you shortly.", ringing(20)], then: "staff" },
      staff: { kind: "person", say: "Medicopy, this is Riley. How can I help you?", patience: 8, replies: [] },
    }),
    expect: { keys: ["5", "9", "1", "1", "1"], silent: true, answer: /medicopy\.net\/patients.*authorization form/ },
  },
  {
    name: "Clinic to records company, closed",
    from: "Dec 26, twice. One call mistook the closing notice for voicemail and reported a plain failure.",
    asks: "records", mode: "never talk", ...records({
      ending: { kind: "recording", closed, say: ["Thank you for calling Medicopy.", officeClosed, "If you know your party's three-digit extension, you may dial it now to leave a voicemail. Our team is currently unavailable to take your call.", "Thank you for calling. Goodbye."], after: 1, then: "hang up" },
    }),
    expect: { keys: ["5", "9", "1", "1", "1"], silent: true, closed: /Monday through Friday/ },
  },
  {
    name: "Clinic to records company, hung up right after the answer",
    from: "Dec 26, on the practice line. The steps were heard in full, but the last read missed them and the call was reported as failed.",
    asks: "records", mode: "never talk", ...records({
      ending: { kind: "recording", answer: onlineAnswer, finalRead: "partial", say: ["Medicopy processes medical records requests on behalf of your health care provider.", onlineSteps], after: 0.8, then: "hang up" },
    }),
    expect: { keys: ["5", "9", "1", "1", "1"], silent: true, answer: /medicopy\.net\/patients.*authorization form/ },
  },
  {
    name: "Tucson weather line",
    from: "Dec 25. The first call reached the forecast but returned no answer.",
    asks: "forecast", mode: "never talk",
    start: "main",
    steps: {
      main: { kind: "menu", say: tucson, keys: { 2: "areas" }, after: 3, then: "main", options: [{ key: "2", text: "For lower elevation and desert forecasts, press two.", destination: "lower elevation and desert forecasts" }] },
      areas: { kind: "menu", say: "For the Tucson metro area, press one. For Sierra Vista and Benson, press two. For Nogales and Santa Cruz County, press three. For Sells and Tohono O'odham, press four.", keys: { 1: "forecast" }, after: 3, then: "areas",
        options: [{ key: "1", text: "For the Tucson metro area, press one.", destination: "Tucson metro area" }] },
      forecast: { kind: "recording", say: "The forecast for the Tucson metro area, Green Valley and Marana, issued at one fifty-eight p.m. Mountain Standard Time. Tonight, breezy, clear, much colder. Lows twenty-four to thirty. West wind fifteen to twenty-five miles per hour. Wednesday, sunny, highs forty-three to forty-nine. Northwest wind around ten miles per hour. Wednesday night, clear, lows twenty-eight to thirty-four. Thursday, sunny. Highs fifty to fifty-six.", after: 2, then: "forecast",
        finalRead: "partial", answer: { when: "Wednesday, sunny, highs forty-three to forty-nine.", answer: "Tucson metro: tonight clear and breezy, lows 24 to 30°F. Wednesday sunny, highs 43 to 49°F." } },
    },
    expect: { keys: ["2", "1"], silent: true, answer: /43 to 49/ },
  },
  {
    name: "Longmont library, in Spanish",
    from: "Dec 26, passed. The recording repeats without a pause.",
    asks: "library", mode: "never talk",
    start: "main",
    steps: {
      main: { kind: "menu", say: recordedPass, keys: { 1: "hours", 5: "voicemail" }, after: 1, then: "main",
        options: [{ key: "1", text: "Para información sobre la ubicación y el horario de la biblioteca, presione 1.", destination: "la ubicación y el horario de la biblioteca" }] },
      voicemail: { kind: "voicemail", say: "Deje su mensaje después del tono.", invitation: "Deje su mensaje después del tono", after: 20, then: "hang up" },
      hours: { kind: "recording", say: libraryAnswer, after: 0.5, then: "hours",
        answer: { when: "y domingo de la una hasta las cinco.", answer: "409 Kimbark Street. Monday to Thursday 9 to 8, Friday and Saturday 9 to 5, Sunday 1 to 5." } },
    },
    expect: { keys: ["1"], silent: true, answer: /Kimbark.*Sunday 1 to 5/ },
  },
];

const REQUESTS = {
  gym: { summary: "Ask whether the hotel gym has a Peloton bike that guests can use.", opening_ask: GYM, objective: PELOTON },
  coolant: { summary: coolantGoal, opening_ask: "Do you have a BMW-compatible G48 coolant in stock today?" },
  loan: { summary: "Speak with a lending specialist about applying for a car loan.", opening_ask: "I'd like to ask about applying for a car loan." },
  records: { summary: RECORDS, opening_ask: RECORDS },
  forecast: { summary: FORECAST, opening_ask: FORECAST },
  library: { summary: LIBRARY, opening_ask: LIBRARY },
};

// The one place that turns what a caller wanted into Callwright's settings. When
// the settings change, change this and keep every expected outcome.
const MODES = { "talk": undefined, "quiet until needed": "inquiry", "never talk": "navigate" };

export function jobFor(script) {
  const { objective: _, ...request } = REQUESTS[script.asks];
  const silent = script.mode === "never talk", exit = script.exit;
  return {
    call_type: "general_inquiry",
    target: { business_name: script.name.split(",")[0], phone_number: "+15550001111" },
    principal: script.connect ? { name: "Alex Example" } : { anonymous: true },
    request: { ...request, ...(!silent && !exit && !script.connect && { goal_type: "information" }) },
    constraints: silent || exit
      ? ["Supply no personal details.", "Leave no message.", "Make no actual request for records or services."]
      : ["No booking.", "No callback.", "No voicemail.", "Do not offer personal details.", "Answer honestly if asked about AI."],
    scenario_details: { ...(MODES[script.mode] && { phone_menu_mode: MODES[script.mode] }), ...(exit && { phone_menu_exit: exit }) },
    ...(script.onVoicemail && { overrides: { on_voicemail: script.onVoicemail } }),
  };
}
