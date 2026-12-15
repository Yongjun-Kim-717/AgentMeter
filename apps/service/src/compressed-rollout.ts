import { createReadStream } from 'node:fs';
import { createZstdDecompress } from 'node:zlib';
export interface RolloutReader {
  read(buffer:Buffer,offset:number,length:number,position:number):Promise<{bytesRead:number}>;
  stat():Promise<{size:number}>;
  close():Promise<void>;
}
/** Bounded in-memory window; never writes decompressed prompts/reasoning to disk. */
export async function compressedWindow(path:string,offset:number,limit:number,firstLine=false) {
  const start=Math.max(0,offset-128),end=offset+limit;
  const input=createReadStream(path),decoder=createZstdDecompress();
  input.on('error',error=>decoder.destroy(error));input.pipe(decoder);
  const chunks:Buffer[]=[];let position=0,eof=true;
  try {
    for await(const value of decoder) {
      const chunk=Buffer.from(value),next=position+chunk.length;
      if(next>start&&position<end)chunks.push(chunk.subarray(Math.max(0,start-position),Math.min(chunk.length,end-position)));
      position=next;
      if(position>=end||firstLine&&chunk.includes(10)){eof=false;break;}
    }
  } finally {input.destroy();decoder.destroy();}
  const data=Buffer.concat(chunks);
  return {data,start,eof,size:Math.min(position,end)+(eof?0:1)};
}
export async function openCompressedRollout(path:string,offset:number,budget:number):Promise<RolloutReader> {
  const window=await compressedWindow(path,offset,budget);
  return {
    stat:async()=>({size:window.size}),close:async()=>{},
    read:async(buffer,targetOffset,length,position)=>{
      if(position<window.start)return {bytesRead:0};
      const from=position-window.start,bytesRead=Math.max(0,Math.min(length,window.data.length-from));
      window.data.copy(buffer,targetOffset,from,from+bytesRead);return {bytesRead};
    },
  };
}
