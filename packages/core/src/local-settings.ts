import { readFileSync } from 'node:fs';
import { isAbsolute, relative, resolve,sep } from 'node:path';
export interface LocalSettings { contentMode?:'metadata'|'masked'; schemaVersion:1; workspace:string; codexHome:string; data:string; port:number }
export function validateSettings(value:unknown):LocalSettings {
  if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('설정은 JSON 객체여야 합니다.');
  const v=value as Record<string,unknown>;
  if(v.schemaVersion!==1||Object.keys(v).some(k=>!['schemaVersion','workspace','codexHome','data','port','contentMode'].includes(k)))throw new Error('지원하지 않는 로컬 설정 형식입니다.');
  for(const key of ['workspace','codexHome','data'])if(typeof v[key]!=='string'||!isAbsolute(v[key] as string))throw new Error(`${key}: 절대 폴더 경로가 필요합니다.`);
  if(typeof v.port!=='number'||!Number.isInteger(v.port)||v.port<0||v.port>65535)throw new Error('포트는 0~65535 정수여야 합니다.');
  const result={schemaVersion:1 as const,workspace:resolve(v.workspace as string),codexHome:resolve(v.codexHome as string),data:resolve(v.data as string),port:v.port};
  const inside=relative(result.codexHome,result.data);
  if(inside===''||(!(inside==='..'||inside.startsWith('..'+sep))&&!isAbsolute(inside)))throw new Error('저장 폴더를 Codex 홈 내부에 둘 수 없습니다. 별도 AgentMeter 데이터 폴더를 지정하세요.');
  if(v.contentMode!==undefined&&v.contentMode!=='metadata'&&v.contentMode!=='masked')throw Error('본문 저장 방식은 metadata 또는 masked입니다.');
  return v.contentMode?{...result,contentMode:v.contentMode}:result;
}
export function readSettings(path:string):LocalSettings|null {
  try{return validateSettings(JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/u,'')));}
  catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return null;throw new Error(`로컬 설정을 읽을 수 없습니다: ${path}. 파일을 확인하거나 다른 이름으로 보존한 뒤 npm.cmd run setup을 실행하세요.`,{cause:e});}
}
