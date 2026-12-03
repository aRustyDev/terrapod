import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';

// An optimization only. These caps prevent untrusted ZIPs from exhausting a
// Worker's memory. Archives outside this subset still retain their zh hash.
const MAX_ARCHIVE = 128 * 1024 * 1024;
const MAX_COMPRESSED_ENTRY = 32 * 1024 * 1024;
const MAX_EXPANDED = 48 * 1024 * 1024;
const MAX_DIRECTORY = 2 * 1024 * 1024;
const MAX_ENTRIES = 64;
const crcTable=Uint32Array.from({length:256},(_,i)=>{ let crc=i; for(let bit=0;bit<8;bit++) crc=(crc>>>1) ^ (0xedb88320 & -(crc&1)); return crc>>>0; });
function crc32(bytes:Uint8Array):number { let crc=0xffffffff; for(const byte of bytes) crc=(crc>>>8)^crcTable[(crc^byte)&255]; return (crc^0xffffffff)>>>0; }
const u16 = (b:Uint8Array, p:number) => b[p] | b[p+1]<<8;
const u32 = (b:Uint8Array, p:number) => (b[p] | b[p+1]<<8 | b[p+2]<<16 | b[p+3]<<24) >>> 0;
async function read(bucket:R2Bucket, key:string, offset:number, length:number):Promise<Uint8Array> {
 if(offset<0 || length<0) throw new Error('Invalid ZIP range');
 if(length===0) return new Uint8Array();
 const object=await bucket.get(key,{range:{offset,length}});
 if(!object || !('body' in object)) throw new Error('Missing ZIP');
 const bytes=new Uint8Array(await object.arrayBuffer());
 if(bytes.length!==length) throw new Error('Truncated ZIP'); return bytes;
}
/** Compute Go dirhash.HashZip h1 for a bounded subset of ZIPs; otherwise null. */
export async function providerH1(bucket:R2Bucket,key:string):Promise<string|null> {
 try {
  const meta=await bucket.head(key); if(!meta || meta.size<22 || meta.size>MAX_ARCHIVE) return null;
  const tailSize=Math.min(meta.size,65557), tail=await read(bucket,key,meta.size-tailSize,tailSize);
  let eocd=-1; for(let i=tail.length-22;i>=0;i--) if(u32(tail,i)===0x06054b50 && i+22+u16(tail,i+20)===tail.length) { eocd=i; break; }
  if(eocd<0 || u16(tail,eocd+4)!==0 || u16(tail,eocd+6)!==0) return null;
  const count=u16(tail,eocd+10), directorySize=u32(tail,eocd+12), directoryOffset=u32(tail,eocd+16);
  if(count!==u16(tail,eocd+8) || count>MAX_ENTRIES || directorySize>MAX_DIRECTORY || directoryOffset+directorySize>meta.size-tailSize+eocd) return null;
  const directory=await read(bucket,key,directoryOffset,directorySize), entries:{name:string,nameBytes:Uint8Array,method:number,compressed:number,expanded:number,offset:number,crc:number}[]=[];
  let cursor=0,total=0; const names=new Set<string>();
  for(let i=0;i<count;i++) {
   if(cursor+46>directory.length || u32(directory,cursor)!==0x02014b50) return null;
   const flags=u16(directory,cursor+8), method=u16(directory,cursor+10), compressed=u32(directory,cursor+20), expanded=u32(directory,cursor+24), nameSize=u16(directory,cursor+28), extra=u16(directory,cursor+30), comment=u16(directory,cursor+32), offset=u32(directory,cursor+42), crc=u32(directory,cursor+16), end=cursor+46+nameSize+extra+comment;
   if(end>directory.length || flags&1 || ![0,8].includes(method) || compressed>MAX_COMPRESSED_ENTRY || expanded>MAX_EXPANDED || (total+=expanded)>MAX_EXPANDED) return null;
   const nameBytes=directory.slice(cursor+46,cursor+46+nameSize), name=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(nameBytes);
   if(!name || /[\r\n\0]/.test(name) || names.has(name)) return null; names.add(name); entries.push({name,nameBytes,method,compressed,expanded,offset,crc}); cursor=end;
  }
  if(cursor!==directory.length) return null;
  entries.sort((a,b)=>Buffer.compare(a.nameBytes,b.nameBytes)); const result=createHash('sha256');
  for(const entry of entries) {
   const header=await read(bucket,key,entry.offset,30); if(u32(header,0)!==0x04034b50 || u16(header,8)!==entry.method || (u16(header,6)&1)) return null;
   const nameSize=u16(header,26), extra=u16(header,28); const localName=await read(bucket,key,entry.offset+30,nameSize);
   if(!Buffer.from(localName).equals(Buffer.from(entry.nameBytes))) return null;
   const start=entry.offset+30+nameSize+extra; if(start+entry.compressed>directoryOffset) return null;
   const bytes=await read(bucket,key,start,entry.compressed);
   const content=entry.method===0?bytes:inflateRawSync(bytes,{maxOutputLength:MAX_EXPANDED});
   if(content.length!==entry.expanded || crc32(content)!==entry.crc) return null;
   result.update(`${createHash('sha256').update(content).digest('hex')}  ${entry.name}\n`);
  }
  return `h1:${result.digest('base64')}`;
 } catch { return null; }
}
