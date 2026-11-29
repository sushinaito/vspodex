import { openSync, fstatSync, readSync, closeSync, writeFileSync } from 'node:fs';
import { createContract, prepareChunk } from './transfer.mjs';

const MAX_INPUT_BYTES=2*1024*1024;
function readJson(path) {
  const fd=openSync(path,'r');
  try {
    const stat=fstatSync(fd);
    if(!stat.isFile()||stat.size>MAX_INPUT_BYTES) throw new Error('Input file size exceeds the 2 MiB byte limit');
    const buf=Buffer.alloc(MAX_INPUT_BYTES+1);let length=0;
    while(length<buf.length) {const n=readSync(fd,buf,length,buf.length-length,null);if(!n) break;length+=n;}
    if(length>MAX_INPUT_BYTES) throw new Error('Input file size exceeds the 2 MiB byte limit');
    let decoded;
    try {decoded=new TextDecoder('utf-8',{fatal:true}).decode(buf.subarray(0,length));}
    catch {throw new Error('Invalid UTF-8 in input');}
    try {return JSON.parse(decoded);}
    catch {throw new Error('Invalid JSON in input');}
  } finally {closeSync(fd);}
}
function save(path,value) {writeFileSync(path,JSON.stringify(value,null,2)+'\n',{flag:'wx',mode:0o600});}
try {
  const [command,catalogFile,...args]=process.argv.slice(2);
  if(command==='inspect'&&args.length===1) {
    const contract=createContract(readJson(catalogFile));save(args[0],contract);
    console.log(JSON.stringify({status:'inspected',catalogHash:contract.hash,tables:contract.tables.length,
      columns:contract.tables.reduce((n,t)=>n+t.columns.length,0),pendingRuntimeItems:contract.pending.length,runtimeReady:false}));
  } else if(command==='prepare'&&args.length===2) {
    const contract=createContract(readJson(catalogFile)),chunk=prepareChunk(contract,readJson(args[0]));save(args[1],chunk);
    console.log(JSON.stringify({status:'prepared',catalogHash:contract.hash,hash:chunk.hash,rows:chunk.rowCount,bytes:chunk.bytes}));
  } else throw new Error('Usage: node cli.mjs inspect <catalog.json> <new-report.json> | prepare <catalog.json> <page.json> <new-chunk.json>');
} catch(error) {
  console.error(error.message);process.exitCode=1;
}
