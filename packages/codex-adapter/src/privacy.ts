import type { EventInput } from '../../contracts/src/index.ts';

// Best effort only. For confidential projects omit message bodies altogether.
export function maskText(value:string){
  return value
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gu,'[비공개 키]')
    .replace(/(?:sk-[a-z0-9_-]{12,}|gh[pousr]_[\w-]{12,}|github_pat_[\w-]{12,}|AKIA[A-Z0-9]{16}|AIza[\w-]{30,}|xox[baprs]-[\w-]{10,}|eyJ[\w-]{10,}\.eyJ[\w-]+\.[\w-]+)/giu,'[키 숨김]')
    .replace(/(Bearer\s+)[^\s"',;]+/giu,'$1[숨김]')
    .replace(/((?:api[_-]?key|secret|password|passwd|access[_-]?token|refresh[_-]?token|auth[_-]?token)["']?\s*[:=]\s*)(?:"[^"\r\n]*(?:"|$)|'[^'\r\n]*(?:'|$)|[^\s,;&]+)/gimu,'$1[숨김]')
    .replace(/[\w.+%-]+@[\w.-]+\.[a-z]{2,}/giu,'[이메일 숨김]')
    .replace(/(?:[A-Z]:[\\/]Users[\\/]|\/(?:Users|home)\/)[^\\/\s]+/giu,'~');
}
export function protectContext(event:EventInput,mode:'metadata'|'masked'):EventInput {
  if(event.payload.method!=='agentmeter/context')return event;
  const p=event.payload;
  const text=mode==='metadata'||typeof p.text!=='string'?null:maskText(p.text);
  const files=mode==='metadata'||!Array.isArray(p.files)?[]:p.files.map(v=>maskText(String(v)));
  return {...event,payload:{...p,text,files}};
}
