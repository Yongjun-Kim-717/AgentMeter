import type { WorkProgress, UsageSignal } from '../../contracts/src/index.ts';

type Check = { level:'attention'|'watch'|'unknown'|'quiet'; title:string; next:string; agentId?:string|undefined };
const count=(v:number)=>v.toLocaleString('ko-KR');

/** Never infer correctness or progress from a running turn or from silence. */
export function workCheck(data:WorkProgress,signals:UsageSignal[]=data.signals,available=true):Check {
  const {task,recent,budgetPercent}=data;
  if(!available||task.status==='disconnected')return {level:'unknown',title:'실시간 관측이 중단됐습니다',next:'아래 값은 마지막 기록입니다. 왼쪽 하단에서 연결과 프로젝트 수집 상태를 확인하세요.'};
  if(task.status==='interrupted'||task.status==='failed')return {level:'attention',title:task.status==='failed'?'작업 실패 기록이 있습니다':'작업 중단 기록이 있습니다',next:'Codex에서 마지막 응답과 종료 사유를 확인하세요.'};
  const failure=signals.find(s=>s.id.startsWith('failure:'));
  if(failure&&(!failure.failure?.laterSuccess||(budgetPercent??0)<100)){
    const a=data.agents.find(a=>a.id===failure.failure?.agentId);
    const prefix=a?(a.kind==='main'?'메인':'작업 에이전트')+' '+a.id.slice(0,8):'';
    const usage=a?.recentTokens!=null?' · 5분간 +'+count(a.recentTokens)+' 토큰'+(a.unknownReports?' (부분합)':''):'';
    const detail=failure.failure;
    const title=detail?'최근 5분, '+detail.label.split(' (종료 ')[0]+' '+detail.count+'회':failure.title;
    const later=detail?.laterSuccess;
    return {level:later?'watch':'attention',agentId:a?.id,title:title+(later?' → 이후 성공 기록 있음':''),
      next:prefix+usage+(prefix?' — ':'')+(later?'성공한 명령이 다를 수 있습니다. 원래 오류가 해결됐는지 확인하세요.':'이후 성공 기록이 없습니다. Codex에서 마지막 오류와 다음 시도를 확인하세요.')};
  }
  if(budgetPercent!==null&&budgetPercent>=100)return {level:'attention',title:'요청 예산을 '+(budgetPercent===100?'모두 썼습니다':'넘었습니다'),next:'예산은 참고값입니다. 남은 작업 범위를 확인하고 계속할지 결정하세요.'};
  if(signals.some(s=>s.id==='activity-gap'))return {level:'watch',title:'토큰은 늘었지만 5분간 공개 활동이 없습니다',next:'Codex에서 실행 중인 도구나 승인 대기가 있는지 확인하세요. 기록이 늦을 수도 있습니다.'};
  if(signals.some(s=>s.id==='pace'))return {level:'watch',title:'최근 5분 사용량이 직전 5분의 '+(recent.tokens!/recent.previousTokens!).toFixed(1)+'배입니다',next:count(recent.previousTokens!)+' → '+count(recent.tokens!)+' 토큰 · 아래 타임라인에서 가장 많이 늘어난 구간을 확인하세요.'};
  if(signals.length)return {level:'watch',title:signals[0]!.title,next:'사용량 근거를 열어 예산과 작업 범위를 비교하세요.'};
  if(task.status==='completed')return {level:'quiet',title:'응답이 끝났습니다',next:'결과가 요청을 충족하는지는 Codex에서 확인하세요.'};
  if(task.status!=='running'||!recent.reports||recent.tokens===null||recent.unknownReports)
    return {level:'unknown',title:recent.reports?'최근 기록만으로 판단하기 어렵습니다':'최근 5분간 사용량 보고가 없습니다',next:'기록이 늦을 수 있습니다. Codex의 현재 활동을 확인하세요.'};
  return {level:'quiet',title:'최근 5분간 반복 실패나 사용량 경고가 없습니다',next:'기록에 나타난 신호만 확인합니다. 작업 방향과 결과의 정확성은 판단하지 않습니다.'};
}
