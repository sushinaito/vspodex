#!/usr/bin/env node
import {readSync,openSync,closeSync,fstatSync,constants} from 'node:fs';
import {createHash} from 'node:crypto';
import {isAbsolute} from 'node:path';
import {fileURLToPath} from 'node:url';
const facets=['thumbnail','metadata','siblings','frame','reverse','identity'];
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const limits={chunkRows:64,chunkBytes:65536,scheduledRows:4096,inputBytes:4*1024*1024,
  thumbnailBytes:2*1024*1024,artifactReadBytes:64*1024*1024};
// This verifies retained bytes, not visual inspection or participant identity.
// No network, decoder, package dependency or model-supplied executable is used.
function thumbnailArtifact(thumbnail,budget) {
  const {path,sha256}=thumbnail?.artifact??{};
  if(typeof path!=='string'||path.length>4096||!isAbsolute(path)
    ||typeof sha256!=='string'||!/^[a-f0-9]{64}$/.test(sha256))return 'missing_thumbnail_artifact';
  let fd;
  try {
    // Refuse symlinks and special files without hanging on e.g. a FIFO.
    fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const stat=fstatSync(fd);
    if(!stat.isFile()||stat.size<4||stat.size>limits.thumbnailBytes)return 'invalid_thumbnail_artifact';
    const capacity=stat.size+1;
    if(capacity>budget.remaining)return 'thumbnail_artifact_budget_deferred';
    budget.remaining-=capacity;
    const data=Buffer.alloc(capacity);let size=0,count;
    while(size<capacity&&(count=readSync(fd,data,size,capacity-size,null))>0)size+=count;
    if(size!==stat.size)return 'changed_thumbnail_artifact';
    const bytes=data.subarray(0,size);
    const jpeg=size>=32&&bytes[0]===0xff&&bytes[1]===0xd8&&bytes[size-2]===0xff&&bytes[size-1]===0xd9;
    const png=size>=24&&bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))
      &&bytes.subarray(12,16).equals(Buffer.from('IHDR'))&&bytes.readUInt32BE(16)>0&&bytes.readUInt32BE(20)>0;
    const webp=size>=20&&bytes.subarray(0,4).equals(Buffer.from('RIFF'))&&bytes.readUInt32LE(4)+8===size
      &&bytes.subarray(8,12).equals(Buffer.from('WEBP'))
      &&['VP8 ','VP8L','VP8X'].some(marker=>bytes.subarray(12,16).equals(Buffer.from(marker)));
    if(!jpeg&&!png&&!webp)return 'invalid_thumbnail_image_signature';
    if(createHash('sha256').update(bytes).digest('hex')!==sha256)return 'thumbnail_hash_mismatch';
    return null;
  }catch{return 'unreadable_thumbnail_artifact';}
  finally{if(fd!==undefined)closeSync(fd);}
}
function scope(ids,max,allowEmpty=false) {
  if(!Array.isArray(ids)||(!allowEmpty&&!ids.length)||ids.length>max
    ||ids.some(x=>typeof x!=='string'||!uuid.test(x))||new Set(ids.map(x=>x.toLowerCase())).size!==ids.length)
    throw Error('Invalid authoritative scope');
  return ids.map(x=>x.toLowerCase());
}
function chunk({stream_ids,receipts:rows},budget) {
  const ids=scope(stream_ids,limits.chunkRows);
  if(!Array.isArray(rows)||!rows.length||rows.length>limits.chunkRows
    ||Buffer.byteLength(JSON.stringify({stream_ids,receipts:rows}))>limits.chunkBytes)throw Error('Invalid coverage chunk');
  const seen=new Set();
  const results=rows.map(row=>{
    const id=typeof row?.stream_id==='string'?row.stream_id.toLowerCase():null;
    if(!ids.includes(id)||seen.has(id))throw Error('Missing/duplicate stream');
    seen.add(id);
    if(row.skipped) {
      if(!['hidden','absent','ended'].includes(row.skipped)||typeof row.evidence!=='string'||!row.evidence.trim())throw Error('Invalid scope exclusion');
      return {stream_id:id,complete:true,skipped:row.skipped};
    }
    const missing=facets.filter(f=>!row[f]||!['checked','not_applicable','blocked','budget_deferred'].includes(row[f].status)
      ||typeof row[f].evidence!=='string'||!row[f].evidence.trim());
    const artifactError=row.thumbnail?.status==='checked'?thumbnailArtifact(row.thumbnail,budget):null;
    if(artifactError)missing.push(artifactError);
    // Checking a route is not the same as resolving participation. Even a
    // syntactically valid receipt cannot prove the model's evidence is true.
    const unresolved=!Array.isArray(row.unresolved)||row.unresolved.length>0;
    const deferred=artifactError==='thumbnail_artifact_budget_deferred'
      ||facets.some(f=>['blocked','budget_deferred'].includes(row[f]?.status));
    const complete=missing.length===0&&!unresolved&&row.participation_resolved===true
      &&row.thumbnail?.status==='checked'&&row.metadata?.status==='checked'
      &&row.corrections_pending===false;
    return {stream_id:id,complete,missing,unresolved,deferred};
  });
  if(seen.size!==ids.length)throw Error('Missing scoped stream receipts');
  return results;
}
export function assess(input) {
  let results;
  const budget={remaining:limits.artifactReadBytes};
  if(input?.mode==='batch') results=chunk(input,budget);
  else if(input?.mode==='scheduled') {
    const ids=scope(input.stream_ids,limits.scheduledRows,true);
    if(!Array.isArray(input.chunks)||input.chunks.length>limits.scheduledRows)throw Error('Invalid scheduled chunks');
    results=input.chunks.flatMap(item=>chunk(item,budget));
    const seen=new Set();
    for(const row of results) {
      if(!ids.includes(row.stream_id)||seen.has(row.stream_id))throw Error('Overlapping/out-of-scope chunks');
      seen.add(row.stream_id);
    }
    if(seen.size!==ids.length)throw Error('Missing scheduled coverage');
    if(!ids.length)return {status:'no_applicable_streams',finish_requested_succeeded:true,reviewed:0,streams:[]};
  } else throw Error('Expected batch or scheduled mode');
  return {status:'coverage',finish_requested_succeeded:results.every(r=>r.complete),reviewed:results.filter(r=>!r.skipped).length,streams:results};
}
if(process.argv[1]===fileURLToPath(import.meta.url)) {
  try{
    const buffer=Buffer.alloc(limits.inputBytes+1);let size=0,count;
    while(size<buffer.length&&(count=readSync(0,buffer,size,buffer.length-size,null))>0)size+=count;
    if(size>limits.inputBytes)throw Error('Local input bound exceeded');
    const r=assess(JSON.parse(buffer.subarray(0,size).toString('utf8')));console.log(JSON.stringify(r));process.exitCode=r.finish_requested_succeeded?0:3;
  }catch{console.log(JSON.stringify({finish_requested_succeeded:false,status:'invalid_coverage'}));process.exitCode=1;}
}
