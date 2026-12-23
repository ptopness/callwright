// Sample lengths come from live transcript polls. Interpolate word delivery
// within each sample. These are not timestamps for individual audio frames.
export function fixedRecording({goal, text, checkpoints, duration, marks}) {
  const speech=[];
  let prev=0,offset=0,space="";
  for(const [at,end] of checkpoints){
    const words=text.slice(offset,end).match(/\s*\S+|\s+$/gu)??[];
    for(const [i,word] of words.entries()){
      if(!word.trim()){space+=word;continue;}
      speech.push([Math.round(prev+(at-prev)*(i+1)/words.length),space+word]);
      space="";
    }
    prev=at;
    offset=end;
  }
  if(offset!==text.length)throw Error("Missing end of recording");
  return {goal,stages:[{fixed:true,speech,duration,marks}]};
}
