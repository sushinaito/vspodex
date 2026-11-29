// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect,it,vi } from 'vitest';
import { CollaboratorChips } from './_collaborator-chips';
import type { StreamCollaboratorRow } from '@/lib/collaborators/types';
vi.mock('next/link',()=>({default:(props:React.ComponentProps<'a'>&{prefetch?:boolean})=>{const clean={...props};delete clean.prefetch;return <a {...clean}/>;}}));
it('expires an unconfirmed LIVE badge locally while preserving the original recording link',async()=>{
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  const host=document.createElement('div');document.body.append(host);
  const root=createRoot(host);
  const chip:StreamCollaboratorRow={rawName:'Ririmu',reviewStatus:'approved',channel:null,relatedStream:null,
    external:{id:'11111111-1111-4111-8111-111111111111',displayName:'Ririmu',platform:'youtube',channelUrl:null,avatarUrl:null,
      activeStream:{platform:'youtube',platformVideoId:'4M4hPaRnJqg',status:'live',liveVerified:true,verifiedUntil:new Date(Date.now()+1000).toISOString()}}};
  try {
    await act(async()=>root.render(<CollaboratorChips collabs={[chip]} locale="en"/>));
    expect(host.querySelector('.ts-watch-collabs__partner-badge--live')).not.toBeNull();
    const link=host.querySelector('a');
    await act(async()=>vi.advanceTimersByTimeAsync(1001));
    expect(host.textContent).toContain('Status unknown');
    expect(host.querySelector('a')).toBe(link);
    expect(link?.getAttribute('href')).toBe('/watch/youtube/4M4hPaRnJqg');
    chip.external!.activeStream!.status='ended';
    await act(async()=>root.render(<CollaboratorChips collabs={[chip]} locale="en"/>));
    expect(host.querySelector('.ts-watch-collabs__partner-badge--ended')).not.toBeNull();
  } finally {await act(async()=>root.unmount());host.remove();vi.useRealTimers();vi.unstubAllGlobals();}
});
