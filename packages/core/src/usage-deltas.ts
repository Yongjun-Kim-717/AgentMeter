import type { StoredEvent } from '../../contracts/src/index.ts';
export const usageFields=['total_tokens','input_tokens','output_tokens','cached_input_tokens'] as const;
export type UsageCounters=Record<typeof usageFields[number],number|null>;
const count=(value:unknown)=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0?value:null;
/** One conservative ledger for both request details and the usage dashboard. */
export function usageDeltas(events:StoredEvent[]):Map<string,UsageCounters>{
  const result=new Map<string,UsageCounters>(),previous=new Map<string,UsageCounters>(),uncertain=new Set<string>();
  for(const e of events)if(e.payload.method==='agentmeter/thread'&&e.payload.uncertainBaseline&&typeof e.payload.threadId==='string')uncertain.add(e.payload.threadId);
  for(const e of events.slice().sort((a,b)=>a.at.localeCompare(b.at)||a.seq-b.seq)){
    const p=e.payload;if(p.method!=='agentmeter/observed-usage'||typeof p.threadId!=='string')continue;
    const id=p.threadId,usage=p.usage as Record<string,unknown>|undefined,prior=previous.get(id);
    const current=Object.fromEntries(usageFields.map(f=>[f,count(usage?.[f])])) as UsageCounters;
    if(p.uncertain||current.total_tokens===null||(prior?.total_tokens!=null&&current.total_tokens<prior.total_tokens))uncertain.add(id);
    const delta=Object.fromEntries(usageFields.map(f=>{
      const value=current[f],before=prior?.[f]??0;
      return [f,uncertain.has(id)||value===null||prior?.[f]===null||value<before?null:value-before];
    })) as UsageCounters;
    previous.set(id,current);result.set(e.key,delta);
  }
  return result;
}
