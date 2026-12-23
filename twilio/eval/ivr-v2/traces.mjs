import { objective, returningMenu, forecast } from "../../test/fixtures/tucson.mjs";
import { generalGoal, libraryAnswer, hours } from "../../test/fixtures/longmont.mjs";

// Public weather recording. Two saved V1 Terra responses and measured durations.
// Inter-event spacing and marks are reconstructed. All other judgments are scripted.
const saved = {
  "menu": " Hello You have reached the National Weather Service Information Line for Tucson, Arizona. For current weather observations, press one. For lower elevation and desert forecasts, press two. For higher elevation and mountain forecasts, press three. For daily climate information, press four. For the current daily weather synopsis, press.",
  "locations": " For the Tucson metro area, press one. For Sierra Vista and Benson, press two.",
  "pass": " The forecast for the Tucson metro area, Green Valley and Marana, issued at 1.58 PM Mountain Standard Time. Freeze warning in effect from 11 PM this evening to 9 AM Mountain Standard Time Friday. Tonight, breezy, clear. Much colder. Lows twenty four to thirty. West wind fifteen to twenty five miles per hour decreasing to ten to fifteen miles per hour after midnight. Wednesday, sunny. Highs forty three to forty nine. Northwest wind around ten miles per hour. Wednesday night, clear. Lows twenty two to twenty eight. North wind around ten miles per hour becoming east around five miles per hour after midnight. Thursday, sunny, warmer. Highs fifty-one to fifty seven. East wind around five miles per hour becoming northeast around ten miles per hour in the afternoon. Thursday night, mostly clear. Lows twenty six to thirty four. Northeast wind around five miles per hour becoming southeast after midnight. Christmas Day, mostly sunny. Highs sixty two to sixty eight. Friday night, clear. Lows thirty-two to thirty eight. Saturday, sunny. Highs sixty four to seventy. Saturday night through Sunday night, clear. Lows thirty-five to forty-one. Highs sixty five to seventy-one. Monday and Monday night, mostly clear. Highs sixty-six to seventy two. Lows thirty-nine to forty-five. Tuesday, partly cloudy with a ten percent chance of showers. Highs sixty two to sixty eight. For the Tucson metro area, press one. For Sierra Vista and Benson, press two. For Nogales and Santa Cruz County, press three. For Sells and Tohono O'odham, press four. For Eloy, Picacho Peak, and South Central Pinal County, press five. ",
  "more": "For Mammoth, Oracle, and Southeast Pinal County, press six. For Ajo and Western Pima County, press seven. For Douglas and Willcox,",
  "reads": [
    {
      "result": {
        "ending": "options",
        "answer": "Tucson metro forecast issued 1:58 PM MST: Freeze warning from 11 PM tonight to 9 AM Friday. Tonight clear, breezy and much colder, lows 24–30. Wednesday sunny, highs 43–49; Thursday sunny and warmer, highs 51–57; Christmas Day mostly sunny, highs 62–68. Friday night clear; Saturday sunny, highs 64–70. Sunday through Monday mostly clear, with highs up to 72. Tuesday partly cloudy with a 10% chance of showers, highs 62–68.",
        "progress": "complete",
        "keys": "",
        "mapping": "none",
        "state": "answer",
        "destination": ""
      },
      "ms": 3569
    },
    {
      "result": {
        "ending": "options",
        "answer": "Tucson metro forecast issued 1:58 PM MST: freeze warning 11 PM tonight to 9 AM Friday. Tonight clear and breezy, low 24–30. Wednesday sunny, high 43–49. Thursday sunny and warmer, high 51–57. Christmas Day mostly sunny, high 62–68. Saturday sunny, high 64–70. Tuesday partly cloudy with a 10% chance of showers, high 62–68.",
        "progress": "complete",
        "keys": "",
        "mapping": "none",
        "state": "replay",
        "destination": ""
      },
      "ms": 5457
    }
  ]
};

const press = (key,route,offer,transition="new") =>
  ({action:"press",key,route,offer,transition,access:"public",scene:"menu",progress:"missing"});
const answer = (answer,evidence,scene="recording") =>
  ({action:"wait",scene,progress:"complete",answer,evidence});
const wait = {action:"wait",scene:"recording",progress:"missing"};
const prefix = [
  [17000,"hear",saved.menu],[17621,"read"],[19931,"resolve",press("2","desert forecasts",1,"initial")],
  [20331,"mark",1],[21500,"hear",saved.locations],[22000,"read"],
  [24100,"resolve",press("1","Tucson metro",2)],[24500,"mark",2]
];
const [a,b]=saved.reads;
const records=[
  ["For current or prior patients press five","5","existing patient"],
  ["For medical records press nine","9","records"],
  ["To transfer to our records partner press one","1","records partner"],
  ["To request or check the status of records press one","1","request records"],
  ["If you are a patient or provider, press one","1","patient"]
];
export const traces = [
  {name:"Tucson old tail",goal:objective,expected:{digits:"2"},events:[
    [17000,"hear","For lower elevation and desert forecasts, press 2"],[17621,"read"],
    [18900,"hear"," For higher elevation and mountain"],[19931,"resolve",press("2","desert forecasts",1,"initial")],
    [20110,"hear"," forecasts, press 3"],[20331,"mark",1],[21120,"read"],
    // Deliberately inject the same bad recommendation; only the old segment offers it.
    [23623,"resolve",press("2","desert forecasts",1)],[24000,"end","remote"]
  ]},
  ...[false,true].map(continuous=>({
    name:continuous ? "Tucson returning menu" : "Tucson quiet control",goal:objective,expected:{digits:"21",facts:["Tucson","24–30","Wednesday","43–49"]},events:[
    ...prefix,[90000,"hear",saved.pass],[90500,"read"],[92400,"hear",saved.more],
    [90500+a.ms,"resolve",answer(a.result.answer,3),a.result],
    // Same transcript, same response times. Only audio activity varies.
    ...(continuous ? Array.from({length:80},(_,i)=>[92500+i*100,"audio"]) : []),
    [95000,"read"],[95000+b.ms,"resolve",answer(b.result.answer,3,"replay"),b.result],
    [100800,"end","remote"]
  ].sort(([t],[u])=>t-u)})),
  {name:"Tucson wrong region",goal:objective,expected:{digits:"21",facts:["Tucson","69–75","42–48"]},events:[
    ...prefix.slice(0,4),[22000,"hear","The forecast for the upper San Pedro River Valley, including Benson and Sierra Vista."],
    [22500,"read"],[23600,"resolve",wait],[25000,"hear",returningMenu],[25500,"read"],
    [26800,"resolve",press("1","Tucson metro",3)],[27200,"mark",2],
    [50000,"hear",forecast],[50500,"read"],[51200,"resolve",answer("Tucson sunny, highs 69–75. Tonight clear, lows 42–48.",4)],
    [52000,"hear",returningMenu],[52500,"read"],[53600,"resolve",answer("Tucson sunny, highs 69–75. Tonight clear, lows 42–48.",4)],
    [54500,"end","remote"]
  ]},
  {name:"Longmont cutoff",goal:generalGoal,expected:{digits:"1",facts:["409 Kimbark","Sunday 1 to 5"]},events:[
    [5000,"hear",hours],[5500,"read"],[7600,"resolve",press("1","location and hours",1,"initial")],[8000,"mark",1],
    [209000,"hear",libraryAnswer],[209500,"read"],[210001,"end","timeout"],
    [210100,"final",answer("409 Kimbark. Sunday 1 to 5.",2)]
  ]},
  {name:"Records transfer",goal:"How can an existing patient request records?",expected:{digits:"59111",facts:["authorization","email","example.org/patients"]},events:[
    ...records.flatMap(([text,key,route],i)=>{
      const t=5000+i*5000;
      return [[t,"hear",text],[t+500,"read"],[t+2500,"resolve",press(key,route,i+1,i?"new":"initial")],[t+2900,"mark",i+1]];
    }),
    [36000,"hear","Submit an online authorization at example.org/patients using your email."],[36500,"read"],
    [37300,"resolve",answer("Submit authorization with email at example.org/patients",6)],
    [38000,"hear"," Thank you."],[38500,"read"],
    [39200,"resolve",answer("Submit authorization with email at example.org/patients",6)],[40000,"end","remote"]
  ]},
  {name:"Restricted service",goal:generalGoal,expected:{digits:""},events:[
    [4000,"hear","Para información de su cuenta e información general presione cinco"],[4500,"read"],
    [6000,"resolve",{...press("5","account and general",1,"initial"),access:"restricted"}],[7000,"end","remote"]
  ]}
];
