#!/usr/bin/env node
// Uses the existing Chrome binary through an isolated debugging pipe. No install,
// cookies, signed-in profile, login/CAPTCHA bypass, model call or media download.
import {spawn} from 'node:child_process';
import {mkdtempSync,readFileSync,writeFileSync,rmSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
export const limits={seconds:20,transferStopBytes:8*1024*1024,imageBytes:1024*1024,screenshots:2};
export function validate(input) {
 if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.run_id??''))throw Error('invalid_run');
 if(!/^[\w-]{11}$/.test(input.video_id??''))throw Error('invalid_video');
 if(input.seek_seconds!==undefined&&(!Number.isInteger(input.seek_seconds)||input.seek_seconds<0||input.seek_seconds>86400))throw Error('invalid_seek');
 return input;
}
// This expression reads rendered diagnostic elements without copying page HTML.
// Known access screens preserve non-English messages. Generic notifications and
// dialogs are diagnostics, not proof of a denial. Ads are never stream evidence.
export const observePlayer=`(()=>{
 const player=document.querySelector('#movie_player'),v=player?.querySelector('video');
 const visible=e=>e&&e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden'&&getComputedStyle(e).display!=='none';
 const first=(selector,root=document)=>Array.from(root.querySelectorAll(selector)).find(e=>visible(e)&&e.innerText?.trim());
 const error=first('.ytp-error,.ytp-error-content-wrap,ytd-enforcement-message-view-model');
 const access=first('form[action*="consent"],form[action*="sorry"]');
 // Presence is independent of text: loading/image-only modals still obstruct
 // the player. Their label is diagnostic evidence, never a platform denial.
 const modal=Array.from(document.querySelectorAll('[role="dialog"][aria-modal="true"]')).find(visible);
 const notification=first('[role="dialog"],[role="alert"]');
 const ad=player&&first('.ytp-ad-player-overlay,.ytp-ad-preview-container,.ytp-ad-text',player);
 const advertising=!!(player&&(player.classList.contains('ad-showing')||player.classList.contains('ad-interrupting')||ad));
 const diagnostic=error||access||modal||ad||notification||player||(!v?document.body:null);
 const playerDenial=!v&&/sign in to confirm|not a bot|video unavailable|sign in.*age|private video|removed|before you continue/i.test(player?.innerText||'');
 return {text:(diagnostic?.innerText?.trim()||diagnostic?.getAttribute?.('aria-label')?.trim()||'').slice(0,800),source:error?'player_error':access?'access_screen':modal?'modal_dialog':ad?'advertisement':notification?'notification':player?'player':'page',
   blocked:!!(error||access||playerDenial),obstructed:!!modal,advertising,ready:v?.readyState||0,time:v?.currentTime||0,width:v?.videoWidth||0,height:v?.videoHeight||0,paused:v?.paused??true};
})()`;
export async function capture(input) {
 validate(input);
 mkdirSync('/tmp/tsukimi-cursor-evidence',{recursive:true,mode:0o700});
 writeFileSync('/tmp/tsukimi-cursor-evidence/'+input.run_id.toLowerCase()+'.frame.lock','reserved',{flag:'wx',mode:0o600});
 const profile=mkdtempSync(join(tmpdir(),'cursor-frame-'));
 const chrome=spawn('google-chrome-stable',['--headless=new','--remote-debugging-pipe',
   '--disable-background-networking','--no-first-run','--no-default-browser-check',
   '--autoplay-policy=no-user-gesture-required','--mute-audio','--window-size=1280,800',
   '--user-data-dir='+profile,'about:blank'],{detached:true,stdio:['ignore','ignore','ignore','pipe','pipe']});
 const stop=()=>{try{if(chrome.pid)process.kill(-chrome.pid,'SIGKILL');}catch{chrome.kill('SIGKILL');}};
 const pending=new Map();let sequence=0,buffer=Buffer.alloc(0),session,transferred=0,stopped=false;
 let phase='browser';
 const startedAt=Date.now();
 let receipt={status:'capture_unavailable',video_id:input.video_id,complete:false,frames:[],network_bytes_observed:0};
 const fail=()=>{stopped=true;for(const [key,p]of pending){clearTimeout(p.timer);p.reject(Error('chrome_closed'));pending.delete(key);}};
 chrome.on('error',fail);chrome.on('exit',fail);
 const call=(method,params={},scoped=true)=>new Promise((resolve,reject)=>{
   if(stopped)return reject(Error('capture_stopped'));
   const id=++sequence;
   const timer=setTimeout(()=>{pending.delete(id);reject(Error('cdp_timeout'));},3000);
   pending.set(id,{resolve,reject,timer});
   chrome.stdio[3].write(JSON.stringify({id,method,params,...(scoped&&session?{sessionId:session}:{})})+'\0');
 });
 chrome.stdio[3].on('error',fail);
 chrome.stdio[4].on('data',chunk=>{
   buffer=Buffer.concat([buffer,chunk]);if(buffer.length>4*1024*1024){stop();return;}
   let at;while((at=buffer.indexOf(0))>=0){
     let message;try{message=JSON.parse(buffer.subarray(0,at).toString());}catch{stop();return;}
     buffer=buffer.subarray(at+1);
     if(message.id&&pending.has(message.id)){const p=pending.get(message.id);pending.delete(message.id);clearTimeout(p.timer);message.error?p.reject(Error('cdp_error')):p.resolve(message.result);}
     if(message.sessionId===session&&message.method==='Network.dataReceived'){
       transferred+=message.params.encodedDataLength??0;
       if(transferred>=limits.transferStopBytes){receipt.status='network_budget_exhausted';stop();}
     }
   }
 });
 const hardStop=setTimeout(()=>{receipt.status='capture_deadline';stop();},limits.seconds*1000);
 try{
   const target=await call('Target.createTarget',{url:'about:blank'},false);
   session=(await call('Target.attachToTarget',{targetId:target.targetId,flatten:true},false)).sessionId;
   await call('Page.enable');await call('Network.enable');
   await call('Emulation.setDeviceMetricsOverride',{width:1280,height:800,deviceScaleFactor:1,mobile:false});
   await call('Page.navigate',{url:'https://www.youtube.com/watch?v='+input.video_id});
   const evaluate=async expression=>(await call('Runtime.evaluate',{expression,returnByValue:true})).result?.value;
   const screenshot=async kind=>{
     phase='screenshot';
     const result=await call('Page.captureScreenshot',{format:'jpeg',quality:70,captureBeyondViewport:false});
     const bytes=Buffer.from(result.data??'','base64');
     if(bytes.length>limits.imageBytes){receipt.status='image_budget_exhausted';return false;}
     if(bytes.length<4||bytes[0]!==0xff||bytes[1]!==0xd8||bytes.at(-2)!==0xff||bytes.at(-1)!==0xd9){receipt.status='invalid_image';return false;}
     phase='artifact';
     // Kept outside the disposable Chrome profile. Success is assigned only
     // after writing an inspectable artifact, never on playback alone.
     const out=mkdtempSync(join(tmpdir(),'cursor-frame-evidence-'));
     const file=join(out,'frame.jpg');
     try{writeFileSync(file,bytes,{mode:0o600});}catch(error){rmSync(out,{recursive:true,force:true});throw error;}
     receipt.frames.push({file,bytes:bytes.length,kind});
     phase='browser';return true;
   };
   let sought=false,previousTime=null;
   while(!stopped){
     const state=await evaluate(observePlayer);
     if(!state){receipt.status='player_unavailable';break;}
     // Keep the current structural source even when the screen has no text.
     receipt.diagnostic_source=state.source;
     if(state.text)receipt.diagnostic_text=state.text.slice(0,800);
     else delete receipt.diagnostic_text;
     const blocked=state.blocked;
     if(state.advertising)receipt.advertisement_observed=true;
     let playbackObserved=false;
     if(!blocked&&!state.obstructed&&!state.advertising&&state.ready>=2){
       if(input.seek_seconds!==undefined&&!sought){
         sought=await evaluate(`(()=>{const s=${observePlayer},v=document.querySelector('#movie_player')?.querySelector('video');if(!s.advertising&&!s.blocked&&!s.obstructed&&v&&Number.isFinite(v.duration)){v.currentTime=Math.min(${input.seek_seconds},v.duration);return true}return false})()`);previousTime=null;
       }else if(previousTime!==null&&state.time>previousTime&&state.width>0&&state.height>0){
         // Recheck the same player before pausing; a newly started ad must keep
         // playing naturally within the existing session, never be skipped.
         playbackObserved=await evaluate(`(()=>{const s=${observePlayer},v=document.querySelector('#movie_player')?.querySelector('video');if(s.advertising||s.blocked||s.obstructed||s.ready<2||!s.width||!s.height)return false;v.pause();return true})()`);
         if(playbackObserved){receipt.playback_observed=true;receipt.media_time=state.time;}
         else previousTime=null;
       }else{
         previousTime=state.time;
         await evaluate(`(()=>{const s=${observePlayer},v=document.querySelector('#movie_player')?.querySelector('video');if(v&&!s.advertising&&!s.blocked&&!s.obstructed){v.muted=true;v.play().catch(()=>{});}return true})()`);
       }
     }else previousTime=null;
     if(blocked||playbackObserved){
       if(blocked){receipt.status='playback_blocked';receipt.blocker=state.text;}
       if(await screenshot(blocked?'blocker':'playback'))receipt.status=blocked?'playback_blocked':'frame_captured';
       break;
     }
     // Leave room inside the same hard deadline for one diagnostic image.
     // Unknown/localized text is evidence even when it cannot be categorized.
     if(Date.now()-startedAt>=15000){
       receipt.status=state.advertising?'advertisement_unverified':'playback_unverified';
       await screenshot('diagnostic');break;
     }
     await new Promise(resolve=>setTimeout(resolve,250));
   }
 }catch(error){
   if(!['capture_deadline','network_budget_exhausted'].includes(receipt.status)) {
     receipt.status=phase==='screenshot'?'screenshot_failed':phase==='artifact'?'artifact_failed':'capture_unavailable';
     receipt.reason=phase==='screenshot'?(error.message==='cdp_timeout'?'screenshot_timeout':'screenshot_unavailable')
       :phase==='artifact'?'artifact_write_failed':'browser_unavailable';
   }
 }
 finally{
   clearTimeout(hardStop);stop();fail();
   receipt.network_bytes_observed=transferred;
   receipt.network_limit_note='Stop threshold; in-flight traffic and browser overhead may exceed observed CDP bytes.';
   // Wait for process exit before removing the disposable profile.
   if(chrome.exitCode===null&&chrome.signalCode===null)await Promise.race([new Promise(resolve=>chrome.once('exit',resolve)),new Promise(resolve=>setTimeout(resolve,1000))]);
   rmSync(profile,{recursive:true,force:true});
 }
 return receipt;
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
 try{const raw=readFileSync(0,'utf8');if(Buffer.byteLength(raw)>1024)throw Error();console.log(JSON.stringify(await capture(JSON.parse(raw))));}
 catch{console.log(JSON.stringify({status:'invalid_input_or_capability',complete:false,frames:[]}));process.exitCode=1;}
}
