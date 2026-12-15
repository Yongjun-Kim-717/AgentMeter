import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,mkdir,writeFile,rm,cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,resolve,sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { validateSettings,readSettings } from '../packages/core/src/local-settings.ts';
import { serviceConfig } from '../apps/service/src/config.ts';
async function sandbox(fn:(dir:string)=>Promise<void>){const dir=await mkdtemp(join(tmpdir(),'agentmeter-install-'));try{await fn(dir);}finally{const target=resolve(dir);if(!target.startsWith(resolve(tmpdir())+sep))throw Error('Unsafe cleanup');await rm(target,{recursive:true,force:true});}}
test('local settings persist absolute personal paths; environment overrides without editing the saved file',async()=>sandbox(async dir=>{
  const config={schemaVersion:1,workspace:join(dir,'프로젝트 A'),codexHome:join(dir,'codex'),data:join(dir,'data'),port:4444};
  const path=join(dir,'agentmeter.local.json');await writeFile(path,JSON.stringify(config));
  const c=serviceConfig({},join(dir,'home'),dir);assert.equal(c.workspace,config.workspace);assert.equal(c.sessions,join(config.codexHome,'sessions'));assert.equal(c.port,4444);assert.equal(c.configured,true);
  const changed=serviceConfig({CODEX_HOME:join(dir,'second'),AGENTMETER_WORKSPACE:join(dir,'other'),AGENTMETER_DATA_DIR:join(dir,'other-data'),AGENTMETER_PORT:'0'},join(dir,'home'),dir);
  assert.equal(changed.sessions,join(dir,'second/sessions'));assert.equal(changed.port,0);assert.equal(changed.workspace,join(dir,'other'));assert.deepEqual(readSettings(path),config);
}));
test('invalid or malformed local settings fail explicitly rather than silently observing a different project',async()=>sandbox(async dir=>{
  const v={schemaVersion:1,workspace:dir,codexHome:join(dir,'codex'),data:join(dir,'data'),port:4317};
  for(const invalid of [{...v,port:65536},{...v,port:1.1},{...v,workspace:'relative'},{...v,unexpected:true},{...v,data:join(dir,'codex/data')},{...v,data:v.codexHome}])assert.throws(()=>validateSettings(invalid));
  await writeFile(join(dir,'agentmeter.local.json'),'{bad');assert.throws(()=>serviceConfig({},dir,dir),/로컬 설정/);
}));
test('new home defaults to its own sessions and unconfigured state, without requiring Codex CLI',async()=>sandbox(async dir=>{
  const c=serviceConfig({},join(dir,'fresh-user'),dir);assert.equal(c.configured,false);assert.equal(c.sessions,join(dir,'fresh-user/.codex/sessions'));assert.equal(c.data,join(dir,'data'));assert.equal(readSettings(c.settingsFile),null);
}));
test('clean source start reports missing UI build before loading services or creating personal data',async()=>sandbox(async dir=>{
  await mkdir(join(dir,'scripts'));for(const name of ['start.mjs','bootstrap.mjs'])await cp(resolve('scripts',name),join(dir,'scripts',name));
  const result=spawnSync(process.execPath,[join(dir,'scripts/start.mjs')],{encoding:'utf8',windowsHide:true});assert.equal(result.status,1);assert.match(result.stderr,/화면 빌드가 없습니다/);assert.equal(readSettings(join(dir,'agentmeter.local.json')),null);
}));
