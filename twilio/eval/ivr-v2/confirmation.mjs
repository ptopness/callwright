// Replay only the decision boundary. Previous keys and the two complete
// verdicts come from the event logs. Original intermediate summaries were
// not stored. No generated answer or expected key is included in a prompt.
export function reachConfirmation(h, trace) {
  let cursor=0, through=0;
  const hear=(end,at)=>{
    if(end>cursor){
      h.hear(trace.text.slice(cursor,end),at);
      through++;
      cursor=end;
    }
  };
  for(const [i,tone] of trace.history.entries()){
    const at=tone.sentAt-tone.elapsed;
    hear(tone.selected,at-500);
    const q=h.request(at);
    const offer=through;
    hear(tone.sent,tone.sentAt-1);
    const result=h.resolve(q.id,{action:"press",scene:"menu",transition:i?"new":"initial",
      progress:"missing",access:"public",key:tone.key,route:tone.route,offer},tone.sentAt);
    if(!result||!h.mark(result.id,tone.sentAt+trace.marks[i]))throw Error("Cannot replay prior tone");
  }
  for(const [i,at] of trace.pairAt.entries()){
    hear(trace.pair[i],at-100);
    const q=h.request(at);
    const evidence=through;
    const returned=at+trace.pairMs[i];
    hear(trace.pair[i+1]??trace.text.length,returned-1);
    h.resolve(q.id,{action:"wait",scene:"recording",progress:"complete",
      evidence,answer:"Prior complete assessment"},returned);
  }
  return trace.pairAt[1]+trace.pairMs[1]+500;
}
