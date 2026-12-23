import {run,scoreTrial} from "./blind.mjs";

function percentile(samples,p){
  const sorted=samples.slice().sort((a,b)=>a-b);
  return sorted[Math.ceil(p*sorted.length)-1]??null;
}

// Pass only tapes from the same prompt version and timing policy. Give graders
// the rubric and answer without the arm or trace before supplying verdicts.
export async function review(cases,tapes,verdicts,candidate="v2"){
  const report={paired:null};
  for(const arm of ["v1",candidate]){
    const requestMs=[],lineMs=[],resultMs=[];
    const a={pending:0,ungraded:0,success:0,live:0,monitors:0,finals:0,failures:0,
      missingUsage:0,input:0,output:0,cached:0,wrongKeys:0,falseAnswers:0,recovered:0,rows:[]};
    for(const [i,c] of cases.entries()){
      const id=arm+"_"+i;
      const main=tapes[id]??[], monitors=tapes[id+"m"]??[];
      const r=await run(c,arm,main);
      if(main.length!==r.reads || monitors.length>r.monitors.length)
        throw Error("Unused response in "+id);
      const final=Number(r.final&&!r.next);
      a.finals+=final;
      a.live+=main.length-final;
      a.monitors+=monitors.length;
      for(const item of [...main,...monitors]){
        if(!item.d)a.failures++;
        if(!item.usage){a.missingUsage++;continue;}
        const [input,output,cached=0]=item.usage;
        a.input+=input;
        a.output+=output;
        a.cached+=cached;
      }
      requestMs.push(...main.map(t=>t.ms));
      const pending=Boolean(r.next)||monitors.length!==r.monitors.length;
      const ungraded=Boolean(r.answer)&&!c.negative&&typeof verdicts[id]!=="boolean";
      if(pending)a.pending++;
      if(ungraded)a.ungraded++;
      if(!r.next){lineMs.push(r.ms);resultMs.push(r.resultAt);}
      const grade=scoreTrial(c,r,verdicts[id]);
      const pass=pending||ungraded ? null : grade.pass;
      if(r.stop==="wrong_key")a.wrongKeys++;
      if(grade.falseAnswer)a.falseAnswers++;
      if(pass)a.success++;
      if(pass&&r.final&&r.answer)a.recovered++;
      a.rows.push({name:c.name,pass,sent:r.sent,played:r.played,stop:r.stop,route:grade.route,
        pending,ungraded,final:r.final,falseAnswer:grade.falseAnswer,errors:r.errors});
    }
    report[arm]={...a,requestP50:percentile(requestMs,.5),requestP95:percentile(requestMs,.95),
      lineP50:percentile(lineMs,.5),resultP50:percentile(resultMs,.5),resultP95:percentile(resultMs,.95)};
  }
  const v1=report.v1, v2=report[candidate];
  if(cases.length && !v1.pending && !v2.pending && !v1.ungraded && !v2.ungraded){
    const paired={wins:0,losses:0,ties:0,routeRegressions:[]};
    for(const [i,b] of v2.rows.entries()){
      const a=v1.rows[i];
      paired[b.pass===a.pass?"ties":b.pass?"wins":"losses"]++;
      if(a.route&&!b.route)paired.routeRegressions.push(b.name);
    }
    report.paired=paired;
  }
  return report;
}
