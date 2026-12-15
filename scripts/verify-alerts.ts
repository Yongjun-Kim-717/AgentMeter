/** Optional retrospective check. No request text, tool output, identifiers or raw rows are printed. */
import { DatabaseSync } from 'node:sqlite';
import { timeline, type ActivityPoint } from '../packages/core/src/activity-timeline.ts';
import type { TaskAgent } from '../packages/contracts/src/index.ts';
import { resolve } from 'node:path';

const [, , file, cutoff]=process.argv;
if(!file)throw Error('node scripts/verify-alerts.ts <database> [exclusive ISO cutoff]');
const until=new Date(cutoff??Date.now()).toISOString();
const db=new DatabaseSync(resolve(file),{readOnly:true});
const totals={windows:0,matched:0,repeat:0,laterSuccess:0,withoutLaterSuccess:0};
try {
  const statement=db.prepare(`SELECT a.run_id, a.task_id, a.agent_id, a.at, a.status, a.exit_code,
    json_extract(p.data,'$.agent.kind') role FROM live_activity a
    JOIN live_task_agents p USING(run_id,task_id,agent_id)
    WHERE a.kind='tool' AND a.tool='CommandExecution' AND a.at<?
    AND json_extract(p.data,'$.agent.kind') IN ('main','worker')
    ORDER BY a.run_id,a.task_id,a.agent_id,a.at,a.seq`);
  let key='',group:ActivityPoint[]=[],actor:TaskAgent|undefined;
  function check(){
    if(!actor)return;
    let start=0;
    for(let i=0;i<group.length;i++){
      const current=group[i]!, end=Date.parse(current.at);
      while(start<i&&Date.parse(group[start]!.at)<=end-300000)start++;
      let last=i;
      while(group[last+1]?.at===current.at)last++;
      const window=group.slice(start,last+1);
      // Independent reference for unambiguous 0/1 outcomes only.
      if(window.some(e=>!(e.exitCode===0&&e.status==='completed'||e.exitCode===1&&e.status==='failed')))continue;
      const failed=window.filter(e=>e.exitCode===1);
      const expected=failed.length>=3;
      const later=expected&&window.some(e=>e.exitCode===0&&e.at>failed.at(-1)!.at);
      const actual=timeline([actor],[],window,end).repeats;
      totals.windows++;
      if(expected){
        totals.repeat++;
        if(later)totals.laterSuccess++;else totals.withoutLaterSuccess++;
      }
      const detail=actual[0]?.failure;
      if(!expected?actual.length===0:actual.length===1&&detail?.count===failed.length&&detail.laterSuccess===later)totals.matched++;
    }
  }
  for(const r of statement.iterate(until)){
    const next=JSON.stringify([r.run_id,r.task_id,r.agent_id]);
    if(next!==key){
      check();key=next;group=[];
      actor={id:'actor',kind:r.role==='main'?'main':'worker',status:'unknown',reports:0,unknownReports:0,tokens:null};
    }
    group.push({agentId:'actor',at:String(r.at),kind:'tool',tool:'CommandExecution',status:String(r.status),exitCode:r.exit_code===null?null:Number(r.exit_code)});
  }
  check();
  console.log(JSON.stringify({until,...totals}));
  if(!totals.windows||totals.windows!==totals.matched)process.exitCode=1;
} finally {db.close();}
