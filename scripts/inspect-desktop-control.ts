import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { AppServerClient } from '../packages/codex-adapter/src/client.ts';
import { findCodex, codexVersion } from '../packages/codex-adapter/src/discovery.ts';
const binary=findCodex(),args=['app-server','proxy',...(process.env.AGENTMETER_CONTROL_SOCKET?['--sock',process.env.AGENTMETER_CONTROL_SOCKET]:[])];
const client=new AppServerClient({command:binary,args,requestTimeoutMs:3000});
const report:Record<string,unknown>={checkedAt:new Date().toISOString(),proxyVersion:codexVersion(binary),mode:'attach-only-read-only',modelCalls:0,interruptRequests:0,configurationChanged:false};
try{
  await client.start();const loaded=await client.request<{data:string[]}>('thread/loaded/list',{});
  Object.assign(report,{connection:'available',loadedCount:loaded.data.length,desktopInterruptionVerified:false});
}catch{
  Object.assign(report,{connection:'unavailable',desktopInterruptionVerified:false,result:'blocked',message:'The configured local control socket is unavailable. No daemon was started and no Desktop work was interrupted.'});
}finally{await client.close();}
await mkdir(resolve('data'),{recursive:true});await writeFile(resolve('data/desktop-control-check.json'),JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify(report,null,2));
if(report.connection!=='available')process.exitCode=2;
