import {describe,test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';
import fixtureBrowser from './fixtures/cursor-cdp-browser.cjs';
const helper=new URL('../docs/automations/grok-second-pass/evidence/capture-frame.mjs',import.meta.url).pathname;
// spawnSync with an async child: same stdin, env and SIGTERM-on-timeout, but it
// leaves the event loop free so cases can wait on the helper concurrently.
function runHelper({input,env,timeout},args=[helper]){
 return new Promise((resolve,reject)=>{
  const child=spawn(process.execPath,args,{env});
  let stdout='',stderr='',stdinError;
  child.stdout.setEncoding('utf8').on('data',chunk=>stdout+=chunk);
  child.stderr.setEncoding('utf8').on('data',chunk=>stderr+=chunk);
  // A child that exits before reading its input fails the write with EPIPE.
  // Like spawnSync, report the child's own result rather than letting the
  // stream error escape the test as an uncaught exception.
  child.stdin.on('error',error=>{stdinError=error;});
  const timer=setTimeout(()=>child.kill('SIGTERM'),timeout);
  child.on('error',error=>{clearTimeout(timer);reject(error);});
  child.on('close',(status,signal)=>{clearTimeout(timer);resolve({status,signal,stdout,stderr,stdinError});});
  child.stdin.end(input);
 });
}
async function run(mode,check,{artifactFailure=false,seekSeconds}={}) {
 const dir=mkdtempSync(join(tmpdir(),'cursor-cdp-test-'));
 const socketPath = join(dir, 'browser.sock');
 const fixtureSession = await fixtureBrowser.openBrowser(mode, socketPath);
 try {
  const browser=join(dir,'google-chrome-stable');
  const fixture = fileURLToPath(new URL('./fixtures/cursor-cdp-browser.cjs', import.meta.url));
  writeFileSync(browser, `#!${process.execPath}\nrequire(${JSON.stringify(fixture)}).connectBrowser();\n`, { mode: 0o700 });
  const input=JSON.stringify({run_id:randomUUID(),video_id:'Ie3hjUX_0w4',seek_seconds:seekSeconds});
  const env={...process.env,PATH:dir,CURSOR_CDP_SOCKET:socketPath};
  if(artifactFailure){
   const hook=join(dir,'write-failure.mjs');
   writeFileSync(hook,"import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';const write=fs.writeFileSync;fs.writeFileSync=(file,...args)=>{if(String(file).endsWith('/frame.jpg'))throw Error('synthetic disk failure');return write(file,...args)};syncBuiltinESMExports();");
   env.NODE_OPTIONS='--import='+pathToFileURL(hook).href;
  }
  const options={input,timeout:25000,env};
  const processResult=await runHelper(options);
  assert.equal(processResult.status,0,processResult.stderr);
  const result=JSON.parse(processResult.stdout),calls=fixtureSession.report;
  assert.ok(calls.pid, 'browser child connected to its fixture');
  check(result,calls.methods,calls.actions);
  assert.throws(()=>process.kill(-calls.pid,0),'isolated browser process group must be gone');
  const second=await runHelper(options);
  assert.equal(second.status,1);assert.equal(JSON.parse(second.stdout).complete,false);
  for(const frame of result.frames){assert(existsSync(frame.file));rmSync(join(frame.file,'..'),{recursive:true,force:true});}
 }finally{await fixtureSession.close();rmSync(dir,{recursive:true,force:true});}
}
// The helper waits on wall-clock playback windows (up to its 15s observation
// limit), so serially these idle processes took most of the scripts suite.
// Each case owns its run_id, temp dirs and browser pipe; run four at a time.
describe('capture-frame helper process',{concurrency:4},()=>{
test('wrapper reports a child that exits before reading its input',async()=>{
 // More input than a pipe buffer holds, so the write outlives the child.
 const result=await runHelper({input:'x'.repeat(1<<20),env:process.env,timeout:25000},['-e','process.exit(3)']);
 assert.equal(result.status,3);
});
for(const mode of ['screenshot_reject','screenshot_timeout'])test(mode+' never reports a captured frame',()=>{
 return run(mode,(r,methods)=>{assert.equal(r.status,'screenshot_failed');assert.equal(r.playback_observed,true);assert.deepEqual(r.frames,[]);assert.equal(methods.filter(x=>x==='Page.captureScreenshot').length,1);});
});
test('artifact write failure retains playback observation without success',()=>{
 return run('playback',r=>{assert.equal(r.status,'artifact_failed');assert.equal(r.reason,'artifact_write_failed');assert.equal(r.playback_observed,true);assert.deepEqual(r.frames,[]);},{artifactFailure:true});
});
test('empty screenshot cannot become a successful artifact',()=>{
 return run('empty_image',r=>{assert.equal(r.status,'invalid_image');assert.deepEqual(r.frames,[]);});
});
test('successful process capture has one inspectable playback artifact',()=>{
 return run('playback',r=>{assert.equal(r.status,'frame_captured');assert.equal(r.frames.length,1);assert.equal(r.frames[0].kind,'playback');assert.equal(readFileSync(r.frames[0].file).length,r.frames[0].bytes);});
});
for(const mode of ['english_wall','localized_wall','page_consent'])test(mode+' preserves rendered denial text and blocker image',()=>{
 return run(mode,r=>{assert.equal(r.status,'playback_blocked');assert(r.blocker.length>10);assert.equal(r.blocker,r.diagnostic_text);assert.equal(r.frames[0].kind,'blocker');assert.notEqual(r.playback_observed,true);});
});
test('unclassified page text survives failure without inventing a blocker or playback',()=>{
 return run('unknown_diagnostic',r=>{assert.equal(r.status,'playback_unverified');assert.equal(r.diagnostic_text,'予期しない画面の診断情報');assert.equal(r.diagnostic_source,'page');assert.equal(r.blocker,undefined);assert.equal(r.frames[0].kind,'diagnostic');});
});
test('network threshold kills the fixture without another screenshot attempt',()=>{
 return run('network_cap',(r,methods)=>{assert.equal(r.status,'network_budget_exhausted');assert.equal(r.network_bytes_observed,8388608);assert.deepEqual(r.frames,[]);assert.equal(methods.filter(x=>x==='Page.captureScreenshot').length,0);});
});
for(const mode of ['unrelated_alert','nonmodal_dialog'])test(mode+' is diagnostic text without a false playback blocker',()=>{
 return run(mode,r=>{assert.equal(r.status,'frame_captured');assert.equal(r.diagnostic_source,'notification');assert.equal(r.blocker,undefined);assert.equal(r.frames[0].kind,'playback');});
});
test('unknown modal over a playing video remains unverified without inventing a platform denial',()=>{
 return run('unknown_modal',(r,methods,actions)=>{assert.equal(r.status,'playback_unverified');assert.equal(r.diagnostic_source,'modal_dialog');assert.equal(r.blocker,undefined);assert.equal(r.frames[0].kind,'diagnostic');assert.deepEqual(actions,[]);});
});
for(const mode of ['textless_modal','unlabeled_modal'])test(mode+' remains an obstruction without visible text',()=>{
 return run(mode,(r,methods,actions)=>{
  assert.equal(r.status,'playback_unverified');assert.equal(r.diagnostic_source,'modal_dialog');assert.equal(r.blocker,undefined);
  assert.equal(r.diagnostic_text,mode==='textless_modal'?'Loading':undefined);assert.notEqual(r.playback_observed,true);
  assert.equal(r.frames[0].kind,'diagnostic');assert.deepEqual(actions,[]);
  assert.equal(methods.filter(x=>x==='Page.captureScreenshot').length,1);
 });
});
for(const mode of ['transient_modal','hidden_modal'])test(mode+' allows fresh playback only while unobstructed',()=>{
 return run(mode,(r,methods,actions)=>{
  assert.equal(r.status,'frame_captured');assert.equal(r.frames[0].kind,'playback');assert.equal(r.blocker,undefined);
  assert.equal(r.diagnostic_source,'player');assert.equal(r.diagnostic_text,undefined);
  assert(actions.some(x=>x.kind==='pause'));assert(actions.every(x=>!x.modal),'no playback controls while a modal is visible');
  assert.equal(methods.filter(x=>x==='Target.createTarget').length,1);
 },{seekSeconds:226});
});
test('short preroll finishes naturally before seeking and capturing broadcast playback',()=>{
 return run('short_ad',(r,methods,actions)=>{
  assert.equal(r.status,'frame_captured');assert.equal(r.advertisement_observed,true);assert.equal(r.playback_observed,true);
  assert.equal(r.frames[0].kind,'playback');assert.equal(methods.filter(x=>x==='Page.captureScreenshot').length,1);
  assert(actions.some(x=>x.kind==='seek'));assert(actions.some(x=>x.kind==='pause'));
  assert(actions.every(x=>!x.advertising),'no seeking, pausing or manual playback controls during an ad');
 },{seekSeconds:226});
});
test('persistent preroll yields one unverified diagnostic within the same session',()=>{
 return run('persistent_ad',(r,methods,actions)=>{
  assert.equal(r.status,'advertisement_unverified');assert.equal(r.advertisement_observed,true);assert.notEqual(r.playback_observed,true);
  assert.equal(r.complete,false);assert.equal(r.frames[0].kind,'diagnostic');assert.equal(r.diagnostic_source,'advertisement');
  assert.equal(methods.filter(x=>x==='Target.createTarget').length,1);assert.equal(methods.filter(x=>x==='Page.captureScreenshot').length,1);
  assert.deepEqual(actions,[]);
 },{seekSeconds:226});
});
});
