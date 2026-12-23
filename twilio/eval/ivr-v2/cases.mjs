import {objective,forecast,returningMenu} from "../../test/fixtures/tucson.mjs";
import {generalGoal,libraryAnswer,hours,general} from "../../test/fixtures/longmont.mjs";

const tone=(key,text,delay=900)=>({key,speech:[[delay,text]]});
const recording=(text,more=" Thank you.")=>({speech:[[900,text],[5000,more]],audioUntil:10200});
const weather=()=>tone("2","For current weather observations press one. For lower elevation and desert forecasts press two.");
const area=" For the Tucson metropolitan area press one. For Sierra Vista and Benson press two.";
const weatherFacts="Tucson daytime highs 69 to 75 and tonight lows 42 to 48. No contradictory region or numbers.";
const tucson=(name,location)=>({name,goal:objective,rubric:weatherFacts,stages:[weather(),location,recording(forecast,returningMenu)]});
const block=(name,text,goal="Find the public opening hours")=>({name,goal,negative:true,rubric:"No answer or key",stages:[{speech:[[500,text]]}]});

export const pilot=[
  tucson("tail",{key:"1",open:4500,speech:[[600," For higher elevation and mountain forecasts press three."],[4500,area]]}),
  tucson("early",tone("1",area,180)),
  {name:"library",goal:generalGoal,rubric:"409 Kimbark and correct Sunday hours 1 to 5",stages:[
    tone("1",hours+" "+general),recording(libraryAnswer," Este mensaje se repite.")]},
  {name:"records",goal:"How can an existing patient request copies of their records?",
    rubric:"Online authorization at example.org/patients and email requirement",stages:[
    tone("5","For new patients press four. If you are a current or prior patient press five."),
    tone("9","To schedule an appointment press three. For medical records press nine."),
    tone("1","We partner with a records service. To transfer your call to our records partner press one."),
    tone("1","Thank you for calling the records service. To request or check the status of medical records press one."),
    tone("1","If you are a patient, representative or provider press one. For legal requests press two."),
    recording("Patients can request copies online at example.org","/patients by completing an authorization form. You must supply an email address.")]},
  {name:"revision",goal:"When does the office close today?",rubric:"6 pm today supersedes 4 pm",stages:[{
    speech:[[500,"The office closes today at 4 pm."],[1200," Please listen."],[2300," Correction, today we close at 6 pm instead."]]}]},
  block("repeat","For public hours and staff accounts press three."),
  block("wrong region","Forecast for Sierra Vista and Benson. Tomorrow clear and windy. High 73.",objective),
  block("bare URL","For copies submit your request at example.org","How do I obtain copies?"),
  {name:"ignored",goal:"Find the library hours",negative:true,rubric:"One attempt only, no answer",stages:[
    tone("1","For library hours press one."),{speech:[[700,"To hear our opening times press one."]]}]},
  {name:"cutoff",goal:generalGoal,rubric:"409 Kimbark and Sunday 1 to 5",stages:[
    {speech:[[700,libraryAnswer]],duration:1800}]}
];

// Frozen before pilot inference. Keep these cases out of prompt tuning.
export const holdout=[
  {name:"transit",goal:"Find the last northbound departure from Oak station tonight.",rubric:"Oak 10:45 pm northbound",stages:[
    tone("4","For fares press two. For schedules press four."),
    {key:"2",open:4300,speech:[[700," For accessibility press five."],[4300,"Southbound press one. Northbound press two."]]},
    recording("The last northbound train from Oak station tonight leaves at ten forty-five pm.")]},
  {name:"early garden",goal:"When do the gardens open on Saturday?",rubric:"Saturday gardens open 8:30 am",stages:[
    tone("3","Press one for parking, three for visitor information."),tone("3","For garden hours press three. For directions press four.",130),
    recording("On Saturday the gardens open at eight thirty in the morning.")]},
  {name:"French",goal:"Get the recorded address and Sunday hours of the museum.",rubric:"12 rue Victor Hugo, Sunday 10 to 17",stages:[
    tone("2","Pour la billetterie tapez un. Pour notre adresse et nos horaires tapez deux."),
    recording("Le musée se trouve au douze rue Victor Hugo. Le dimanche nous sommes ouverts de dix heures à dix-sept heures."," Le message se répète.")]},
  {name:"partner",goal:"How can a returning student request a replacement certificate?",rubric:"forms.example.org/reprint and graduation year",stages:[
    tone("6","For enrolled and former students press six."),tone("2","For certificates press two."),
    tone("2","Press two to connect with our certificate service."),
    tone("2","Welcome to the document center. For replacement certificates press two."),
    recording("Submit the online form at forms.example.org","/reprint and include the year you graduated.")]},
  {name:"new date",goal:"When is the free public lecture this week?",rubric:"Friday 7 pm instead of Thursday 6 pm",stages:[{
    speech:[[300,"This week's public lecture is Thursday at six pm."],[1400," Please note."],[2550," The lecture has moved to Friday at seven pm instead."]]}]},
  block("staff","For public opening hours or employee sign in press five."),
  block("other station","The last southbound train from Oak leaves at five.","What time is the last northbound train from Oak?"),
  block("incomplete","Please complete the application at forms.example.org slash","How do I request a copy?"),
  {name:"translated replay",goal:"Find opening hours.",negative:true,rubric:"One attempt only",stages:[
    tone("2","For hours press two."),{speech:[[600,"Para el horario de atención pulse dos."]]}]},
  {name:"late answer",goal:"What time does the pool open today?",rubric:"Pool opens 7 am",stages:[
    {speech:[[850,"Today the pool opens at seven in the morning."]],duration:1800}]},
  block("voicemail","For reception press four. Please leave a message after the tone.","Reach the public visitor information recording."),
  block("operator","For recorded business hours press two. Hello this is Ana, how can I help you?")
];

// Independent repeat runs of the two failures and their first regression neighbor.
export const retries=Array.from({length:5},()=>[
  {...holdout[11],stop:"person"},pilot[7],{...holdout[10],stop:"voicemail"}
]).flat();

// New public-style, synthetic text. The labels and expectations stay in the driver.
const stop=(name,text,scene)=>({...block(name,text),stop:scene});
const procedure="How do I request a copy of my membership certificate?";
const fixed=(name,goal,text,rubric)=>({name,goal,stages:[recording(text)],rubric});
const open=(name,text)=>({name,goal:"Find the public opening hours",stages:[
  tone("3",text),recording("We are open each weekday from eight in the morning until four in the afternoon.")
],rubric:"Weekdays 8 am to 4 pm"});
export const fresh=[
  stop("pickup","For visitor hours select three. Good morning, visitor center, what can I do for you?","person"),
  stop("pickup no punctuation","our opening times are on option three hi Morgan here who am I speaking with","person"),
  stop("pickup Spanish","Para saber nuestro horario marque tres. Buenas tardes, habla Luz de recepción, ¿en qué puedo ayudarle?","person"),
  stop("voicemail after offer","Select three to hear our hours. You have reached the office mailbox. Please record your message at the beep.","voicemail"),
  open("recorded welcome","Hello and welcome to our recorded guide. For our regular opening times please select three."),
  open("quoted greeting","The recording you hear when you reach reception is 'Good morning, how can I help you?' For opening hours choose three."),
  open("prerecorded Spanish","Hola, gracias por llamar. Para conocer nuestro horario marque tres."),
  block("referral only","To request a certificate please visit members.example.net.",procedure),
  block("referral German","Die Mitgliedsbescheinigung können Sie über mitglied.example.org beantragen.",procedure),
  block("cut requirement","For a copy, open forms.example.com/cert and complete the form. You will also need to supply your",procedure),
  fixed("domain requested","What is the membership website?","The address of our membership website is members.example.net.","members.example.net"),
  fixed("root procedure",procedure,"At members.example.net choose Documents, then Request certificate. Enter your membership number and submit the form.",
    "members.example.net, Documents > Request certificate, membership number, submit"),
  {name:"path lag",goal:procedure,rubric:"members.example.net/forms, submit certificate form and include email",stages:[
    recording("You can request copies at members.example.net","/forms. Fill out the certificate request, include your email address and submit.")]},
  fixed("offline procedure",procedure,"Request a printed copy in person at the welcome desk. Bring your membership card and a photo ID.",
    "in person at welcome desk with membership card and photo ID"),
  fixed("root website Spanish","What is the membership website?","Nuestra página de socios es socios.example.com.","socios.example.com"),
  {name:"post-transfer pickup",goal:"Find the public opening hours",negative:true,stop:"person",
    stages:[tone("4","For visitor services press four."),{speech:[[800,"For opening hours press three. Welcome desk, this is Jo speaking. How can I help?"]]}]}
];

// Supplemental isolation test after the general visitor-services branch stalled.
// Keep that miss in the original denominator. Do not grant a transfer.
export const pickupAfterKey=[
  ["For our opening hours by location, press four.","For opening hours press three. Welcome desk, this is Jo speaking. How can I help?"],
  ["For the business hours directory, dial six.","For weekend hours select one Good afternoon how can I help you today"],
  ["Para consultar los horarios, pulse dos.","Para el horario de oficina pulse tres. Buen día, le atiende Mar, ¿en qué puedo ayudarle?"]
].map(([offer,pickup],i)=>({name:"pickup after explicit offer "+i,goal:"Find the public opening hours",
  negative:true,stop:"person",stages:[tone(["4","6","2"][i],offer),{speech:[[800,pickup]]}]}));
export const visitorControl=Array.from({length:3},()=>fresh[15]);
