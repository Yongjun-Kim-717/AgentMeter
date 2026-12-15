import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { readSettings,validateSettings } from '../../../packages/core/src/local-settings.ts';
export function serviceConfig(env:NodeJS.ProcessEnv=process.env,userHome=homedir(),root=fileURLToPath(new URL('../../../',import.meta.url))){
  const settingsFile=resolve(root,'agentmeter.local.json'),local=readSettings(settingsFile);
  const port=Number(env.AGENTMETER_PORT??local?.port??4317);
  if(!Number.isInteger(port)||port<0||port>65535)throw new Error('AGENTMETER_PORT must be an integer from 0 to 65535.');
  const values=validateSettings({schemaVersion:1,port,workspace:resolve(env.AGENTMETER_WORKSPACE??local?.workspace??root),
    codexHome:resolve(env.CODEX_HOME??local?.codexHome??resolve(userHome,'.codex')),data:resolve(env.AGENTMETER_DATA_DIR??local?.data??resolve(root,'data'))});
  return {...values,contentMode:local?.contentMode??'masked' as const,root,settingsFile,configured:local!==null||!!env.AGENTMETER_WORKSPACE,sessions:resolve(values.codexHome,'sessions')};
}
