// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CollaboratorRefresh } from './_collaborator-refresh';
import { LiveCollaboratorChips } from './_live-collaborator-chips';
import { externalLiveVerifiedUntil } from '@/lib/external-live/timing';
import type { CollabSnapshot } from '@/lib/collaborators/refresh';

const io=vi.hoisted(()=>({load:vi.fn()}));
vi.mock('@/lib/collaborators/refresh-query',()=>({loadCollabSnapshot:io.load}));
vi.mock('@/components/stream-live-state',()=>({STREAM_STATUS_EVENT:'test:status',STREAM_VIEWERS_EVENT:'test:viewers'}));
vi.mock('next/link',()=>({default:(props:React.ComponentProps<'a'>&{prefetch?:boolean})=>{
  const clean={...props};delete clean.prefetch;return <a {...clean}/>;
}}));
const hostId='11111111-1111-4111-8111-111111111111';
const guests=['22222222-2222-4222-8222-222222222222','33333333-3333-4333-8333-333333333333'];
let root:Root,node:HTMLDivElement,base:number;
let get:typeof import('@/app/api/streams/[streamId]/collaborators/route').GET;
let cached:{body:string;expires:number}|undefined;
let fetcher:ReturnType<typeof vi.fn>;
function snapshot(renew=true):CollabSnapshot {
  return {streamId:hostId,status:'live',isClassified:true,live:[],external:[],
    chips:(['youtube','twitch'] as const).map((platform,index)=>{
      // Provider observations arrive independently, after their 20-minute due times.
      const age=Date.now()-base;
      const lag=(index+1)*30_000;
      const cycle=renew?Math.max(0,Math.floor((age-lag)/(20*60_000))):0;
      const checked=base+(cycle?cycle*20*60_000+lag:0);
      return {rawName:platform,reviewStatus:'approved',channel:null,relatedStream:null,
        external:{id:guests[index]!,displayName:platform,platform,channelUrl:null,avatarUrl:null,
          permanentPlatform:platform,activeStream:{platform,platformVideoId:platform==='youtube'?'ABCDEFGHIJK':'123456789',
            status:'live',liveVerified:true,verifiedUntil:externalLiveVerifiedUntil(new Date(checked))}}};
    })};
}
beforeEach(async()=>{
  vi.useFakeTimers();vi.setSystemTime(new Date('2026-09-16T00:00:00Z'));base=Date.now();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  vi.stubEnv('WATCH_COLLAB_REFRESH_ENABLED','1');
  Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});
  sessionStorage.clear();io.load.mockReset();cached=undefined;
  vi.resetModules();({GET:get}=await import('@/app/api/streams/[streamId]/collaborators/route'));
  fetcher=vi.fn(async()=>{
    // Actual handler and its production process cache; model only the CDN's
    // declared max-age before returning the same HTTP body to the real component.
    if(!cached||cached.expires<=Date.now()){
      const response=await get(new Request('https://fixture.test/api'),{params:Promise.resolve({streamId:hostId})});
      expect(response.status).toBe(200);
      const ttl=Number(response.headers.get('Vercel-CDN-Cache-Control')?.match(/s-maxage=(\d+)/)?.[1]);
      expect(ttl).toBe(60);
      cached={body:await response.text(),expires:Date.now()+ttl*1000};
    }
    return new Response(cached.body);
  });
  vi.stubGlobal('fetch',fetcher);
  node=document.createElement('div');document.body.append(node);root=createRoot(node);
});
afterEach(async()=>{await act(async()=>root.unmount());node.remove();vi.useRealTimers();vi.unstubAllGlobals();vi.unstubAllEnvs();});
async function mount(platform:'youtube'|'twitch',renew=true){
  io.load.mockImplementation(async(_id:string,record:(bytes:number)=>void)=>{
    const result=snapshot(renew);record(new TextEncoder().encode(JSON.stringify(result)).length);return result;
  });
  await act(async()=>root.render(<CollaboratorRefresh streamId={hostId} platform={platform} videoId="host" initialStatus="live" enabled>
    <iframe title="stable host"/><LiveCollaboratorChips initial={snapshot(renew).chips} locale="en"/>
  </CollaboratorRefresh>));
}
it.each(['youtube','twitch'] as const)('keeps both platforms LIVE across two renewal/cache cycles on a %s host without more polling',async platform=>{
  await mount(platform);const player=node.querySelector('iframe');
  for(let tick=0;tick<124;tick++){
    await act(async()=>vi.advanceTimersByTimeAsync(30_000));
    expect(node.querySelectorAll('.ts-watch-collabs__partner-badge--live')).toHaveLength(2);
    expect(node.querySelector('.ts-watch-collabs__partner-badge--unknown')).toBeNull();
    expect(node.querySelector('iframe')).toBe(player);
  }
  expect(fetcher).toHaveBeenCalledTimes(62);
  expect(io.load).toHaveBeenCalledTimes(31);
});
it('expires both badges at the fixed deadline if successful-looking cached responses never renew evidence',async()=>{
  await mount('youtube',false);
  await act(async()=>vi.advanceTimersByTimeAsync(24*60_000));
  expect(node.querySelectorAll('.ts-watch-collabs__partner-badge--live')).toHaveLength(2);
  await act(async()=>vi.advanceTimersByTimeAsync(60_001));
  expect(node.querySelectorAll('.ts-watch-collabs__partner-badge--unknown')).toHaveLength(2);
  expect(fetcher).toHaveBeenCalledTimes(25);
});
