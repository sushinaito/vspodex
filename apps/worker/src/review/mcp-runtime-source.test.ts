import {afterEach,describe,expect,it,vi} from 'vitest';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {loadNativeMcpRuntimeSource} from './mcp-runtime-source';

const pin='9c0eabb4003a0224af21a7f7f2f64865709638b3461c2e0d1d1c001a8a252279';
const prefix='docs/automations/grok-second-pass/releases/'+pin;
const checkout=resolve(dirname(fileURLToPath(import.meta.url)),'../../../..');
const commit='a'.repeat(40),identity={commit,dirty:false};
const bootstrap=['scripts/automation-chatgpt-review-mcp.mjs','scripts/automation-chatgpt-review-https.mjs','scripts/automation-review-runtime.mjs','scripts/automation-review-output.mjs'];
const sha=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');
const roots:string[]=[];
function fixture(){
 const root=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'tsukimi-mcp-source-test-')));roots.push(root);
 const from=join(checkout,prefix),to=join(root,prefix);fs.mkdirSync(to,{recursive:true});fs.cpSync(from,to,{recursive:true});
 const entries=JSON.parse(fs.readFileSync(join(to,'runtime-manifest.json'),'utf8')).files as Record<string,string>;
 // Immutable originals stay read-only. Only the owned copies may be tampered
 // by these regressions, including the append-after-stat race.
 for(const name of ['runtime-manifest.json',...Object.keys(entries)])fs.chmodSync(join(to,name),0o600);
 for(const path of bootstrap){fs.mkdirSync(dirname(join(root,path)),{recursive:true});fs.writeFileSync(join(root,path),'// owned source '+path+'\n');}
 return {root,to,entries};
}
afterEach(()=>{vi.restoreAllMocks();for(const root of roots.splice(0))fs.rmSync(root,{recursive:true,force:true});});
describe('fixed native MCP source identity',()=>{
 it('verifies all frozen files and binds exactly four bootstrap bytes in fixed order',()=>{
  const f=fixture(),result=loadNativeMcpRuntimeSource(f.root,identity);
  const expected=sha(JSON.stringify(bootstrap.map(path=>[path,sha(fs.readFileSync(join(f.root,path)))])));
  expect(result).toEqual({commit,runtimeManifestSha256:pin,bootstrapSha256:expected});expect(Object.isFrozen(result)).toBe(true);
  const first=result.bootstrapSha256;fs.appendFileSync(join(f.root,bootstrap[0]!),'// changed bootstrap\n');
  expect(loadNativeMcpRuntimeSource(f.root,identity).bootstrapSha256).not.toBe(first);
  fs.writeFileSync(join(f.root,'scripts/unselected-secret.mjs'),'not read');expect(loadNativeMcpRuntimeSource(f.root,identity).bootstrapSha256).not.toBe(first);
 });
 it('snapshots the validated build commit before any filesystem operation',()=>{
  const f=fixture(),mutable={...identity},original=fs.openSync;
  vi.spyOn(fs,'openSync').mockImplementation(((...args:unknown[])=>{mutable.commit='changed-after-validation';return Reflect.apply(original,fs,args) as number;}) as typeof fs.openSync);
  expect(loadNativeMcpRuntimeSource(f.root,mutable).commit).toBe(commit);
 });
 it.each([{commit:null,dirty:false},{commit:'A'.repeat(40),dirty:false},{commit,dirty:true},{commit,dirty:null}])('rejects unknown or dirty build identity before reading source %j',value=>{
  const f=fixture(),read=vi.spyOn(fs,'openSync');expect(()=>loadNativeMcpRuntimeSource(f.root,value)).toThrow('Native reviewer source unavailable');expect(read).not.toHaveBeenCalled();
 });
 it('rejects noncanonical roots and wrong repository layout with sanitized errors',()=>{
  const f=fixture();for(const path of ['.',f.root+'/../'+f.root.split('/').at(-1),join(f.root,'docs')]){
   expect(()=>loadNativeMcpRuntimeSource(path,identity)).toThrow('Native reviewer source unavailable');
  }
  const linked=f.root+'-link';fs.symlinkSync(f.root,linked);try{expect(()=>loadNativeMcpRuntimeSource(linked,identity)).toThrow('Native reviewer source unavailable');}finally{fs.unlinkSync(linked);}
 });
 it('checks every immutable payload and the manifest rather than trusting the directory name',()=>{
  const f=fixture();for(const name of ['runtime-manifest.json',...Object.keys(f.entries)]){
   const path=join(f.to,name),bytes=fs.readFileSync(path);fs.writeFileSync(path,Buffer.concat([bytes,Buffer.from('tamper')]));
   expect(()=>loadNativeMcpRuntimeSource(f.root,identity)).toThrow('Native reviewer source unavailable');fs.writeFileSync(path,bytes);
  }
 });
 it.each(['missing','symlink','hardlink','directory','oversize'])('rejects %s selected bootstrap without disclosing native paths',kind=>{
  const f=fixture(),path=join(f.root,bootstrap[0]!);fs.unlinkSync(path);
  if(kind==='symlink')fs.symlinkSync(join(f.root,bootstrap[1]!),path);
  if(kind==='hardlink')fs.linkSync(join(f.root,bootstrap[1]!),path);
  if(kind==='directory')fs.mkdirSync(path);
  if(kind==='oversize')fs.writeFileSync(path,Buffer.alloc(131073));
  try{loadNativeMcpRuntimeSource(f.root,identity);expect.fail('must reject');}catch(error){expect(String(error)).toBe('Error: Native reviewer source unavailable');expect(String(error)).not.toContain(f.root);}
 });
 it('rejects a symlinked parent and an aggregate beyond512KiB',()=>{
  const f=fixture(),script=join(f.root,'scripts'),moved=join(f.root,'moved');fs.renameSync(script,moved);fs.symlinkSync(moved,script);
  expect(()=>loadNativeMcpRuntimeSource(f.root,identity)).toThrow('Native reviewer source unavailable');fs.unlinkSync(script);fs.renameSync(moved,script);
  for(const path of bootstrap)fs.writeFileSync(join(f.root,path),Buffer.alloc(131072,32));
  expect(()=>loadNativeMcpRuntimeSource(f.root,identity)).toThrow('Native reviewer source unavailable');
 });
 it('bounds actual FD reads if a selected payload grows between stat and read',()=>{
  const f=fixture(),path=join(f.to,'README.md'),inode=fs.statSync(path).ino,originalStat=fs.fstatSync,originalRead=fs.readSync;
  let selected=-1,initial=0,count=0,changed=false;
  vi.spyOn(fs,'fstatSync').mockImplementation(((fd:number,...args:unknown[])=>{
   const stat=Reflect.apply(originalStat,fs,[fd,...args]) as fs.Stats;
   if(stat.ino===inode&&!changed){selected=fd;initial=stat.size;changed=true;fs.appendFileSync(path,Buffer.alloc(1048576,32));}return stat;
  }) as typeof fs.fstatSync);
  vi.spyOn(fs,'readSync').mockImplementation(((fd:number,...args:unknown[])=>{
   const read=Reflect.apply(originalRead,fs,[fd,...args]) as number;if(fd===selected)count+=read;return read;
  }) as typeof fs.readSync);
  expect(()=>loadNativeMcpRuntimeSource(f.root,identity)).toThrow('Native reviewer source unavailable');expect(changed).toBe(true);expect(count).toBeGreaterThan(0);expect(count).toBeLessThanOrEqual(initial+1);
 });
});
