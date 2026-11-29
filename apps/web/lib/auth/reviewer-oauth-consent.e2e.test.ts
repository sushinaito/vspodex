import {expect,it,vi} from 'vitest';
import http from 'node:http';
import {type AddressInfo} from 'node:net';
import {createRequire} from 'node:module';
import {createReviewerConsentHandler,readReviewerConsentJson,type ReviewerConsentBindingProof} from './reviewer-oauth-consent';
import * as consent from './reviewer-oauth-consent';
const {JSDOM}=createRequire(import.meta.url)('jsdom') as {JSDOM:new(html:string)=>{window:{document:Document;close:()=>void}}};

// Finite failure/quota plan predates this test:
// output/mcp-events-feasibility-20261005/reviewer-consent-local-plan.md.
it('keeps an OFF or incomplete reviewer consent route unavailable without Auth work or public caching',async()=>{
  let calls=0;
  const handler=createReviewerConsentHandler(null,{loadSession:async()=>{calls++;throw Error('must not authenticate');},fetch:async()=>{calls++;throw Error('must not fetch');}});
  for(const method of ['GET','POST']){
    const response=await handler(new Request('https://web.example/auth/reviewer-consent?authorization_id=synthetic',{method}));
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('location')).toBeNull();
  }
  expect(calls).toBe(0);
});

const owner='00000000-0000-4000-8000-000000000001',sessionId='00000000-0000-4000-8000-000000000002';
const issuer='https://owned-auth.example/auth/v1',origin='https://web.example';
const clients=[{mode:'batch',id:'00000000-0000-4000-8000-000000000003',callback:'https://client.example/batch/callback',scopes:['openid']},
  {mode:'scheduled',id:'00000000-0000-4000-8000-000000000004',callback:'https://client.example/scheduled/callback',scopes:['openid']}] as const;
const batchAuthorization='A'.repeat(32),scheduledAuthorization='B'.repeat(32);
const configuration={origin,issuer,ownerSub:owner,apiKey:'synthetic-publishable',clients};
const token=(patch:Record<string,unknown>={})=>{
  const encode=(value:unknown)=>Buffer.from(JSON.stringify(value)).toString('base64url');
  return encode({alg:'ES256'})+'.'+encode({iss:issuer,aud:'authenticated',role:'authenticated',sub:owner,
    session_id:sessionId,is_anonymous:false,iat:Math.floor(Date.now()/1000),exp:Math.floor(Date.now()/1000)+600,...patch})+'.synthetic';
};
const listen=async(server:http.Server)=>{
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  return 'http://127.0.0.1:'+(server.address() as AddressInfo).port;
};
const close=(server:http.Server)=>new Promise<void>((resolve,reject)=>{server.closeAllConnections();server.close(error=>error?reject(error):resolve());});
interface FixtureState {
  token:string;userId:string;detailsPatch:Record<string,unknown>;sparse:boolean;redirectPatch:string;bindingAllowed:boolean;bindingChecks:number;
  calls:{method:string;path:string;action?:string}[];
  decisionHook?:()=>Promise<'drop'|void>;reservations:Map<string,string>;
}
interface Fixture {state:FixtureState;request:(path:string,init?:RequestInit)=>Promise<Response>}
async function fixture(run:(value:Fixture)=>Promise<void>,options:{reserve?:boolean}={}){
  const state:FixtureState={token:token(),userId:owner,detailsPatch:{} as Record<string,unknown>,sparse:false,redirectPatch:'',bindingAllowed:true,bindingChecks:0,reservations:new Map(),calls:[]};
  const upstream=http.createServer(async(req,res)=>{
    const path=req.url!,method=req.method!;state.calls.push({method,path});
    expect(req.headers.authorization).toBe('Bearer '+state.token);
    let answer:unknown;
    if(path==='/auth/v1/user')answer={id:state.userId};
    else {
      const selected=path.includes(batchAuthorization)?clients[0]:clients[1];
      if(method==='POST'){
        const parts:Buffer[]=[];for await(const part of req)parts.push(Buffer.from(part));
        const body=JSON.parse(Buffer.concat(parts).toString());state.calls.at(-1)!.action=body.action;
        expect(Object.keys(body)).toEqual(['action']);
        if(await state.decisionHook?.()==='drop'){res.destroy();return;}
        answer={redirect_url:state.redirectPatch||selected.callback+'?'+(body.action==='approve'?'code=synthetic-code':'error=access_denied&error_description=User+denied')+'&state=synthetic-state'};
      }else answer=state.sparse?{redirect_url:selected.callback+'?code=old-grant&state=synthetic-state'}:
        {authorization_id:path.split('/').at(-1),redirect_uri:selected.callback,client:{id:selected.id,name:'<img src=evil> owned app'},user:{id:owner},scope:'openid',...state.detailsPatch};
    }
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(answer));
  });
  let web:http.Server|undefined;
  try {
    const authUrl=await listen(upstream);
    // Only this trusted fixture adapter maps the fixed synthetic issuer to an
    // owned loopback server. Production configuration never accepts HTTP.
    const authFetch:typeof fetch=async(input,init)=>{
      const parsed=new URL(String(input));expect(parsed.origin).toBe(new URL(issuer).origin);
      return fetch(authUrl+parsed.pathname,{...init,signal:AbortSignal.any([init?.signal as AbortSignal,AbortSignal.timeout(3000)].filter(Boolean))});
    };
    const dependencies={fetch:authFetch,authorizeBinding:async(proof:ReviewerConsentBindingProof)=>{
      state.bindingChecks++;expect(proof.clients).toEqual(clients);expect(proof.session.userId).toBe(owner);
      return state.bindingAllowed&&!state.reservations.has(proof.authorizationId);
    },...(options.reserve===false?{}:{reserveDecision:async(proof:ReviewerConsentBindingProof & {nonceSha256:string})=>{
      state.bindingChecks++;expect(proof.clients).toEqual(clients);expect(proof.session.userId).toBe(owner);
      expect(proof.nonceSha256).toMatch(/^[0-9a-f]{64}$/);
      if(!state.bindingAllowed||state.reservations.has(proof.authorizationId))return false;
      state.reservations.set(proof.authorizationId,proof.nonceSha256);return true;
    }}),loadSession:async(signal:AbortSignal)=>{
      const result=await authFetch(issuer+'/user',{headers:{authorization:'Bearer '+state.token},signal});
      const user=await result.json();return {userId:user.id,accessToken:state.token};
    }};
    const handler=createReviewerConsentHandler(configuration,dependencies);
    web=http.createServer(async(req,res)=>{
      try {
        const parts:Buffer[]=[];for await(const part of req)parts.push(Buffer.from(part));
        const result=await handler(new Request(origin+req.url,{method:req.method,headers:req.headers as HeadersInit,
          ...(parts.length?{body:Buffer.concat(parts)}:{})}));
        res.writeHead(result.status,Object.fromEntries(result.headers));res.end(await result.text());
      }catch {res.writeHead(500);res.end('fixture handler failure');}
    });
    const webUrl=await listen(web);
    await run({state,request:(path:string,init:RequestInit={})=>fetch(webUrl+path,{...init,redirect:'manual',signal:AbortSignal.timeout(4000)})});
  }finally {if(web)await close(web);await close(upstream);}
}
const form=(html:string,decision:string)=>{
  const dom=new JSDOM(html),selected=dom.window.document.querySelector<HTMLFormElement>(`form[data-decision="${decision}"]`)!;
  expect(selected).not.toBeNull();expect(selected.getAttribute('method')).toBe('post');
  const fields=new URLSearchParams();selected.querySelectorAll<HTMLInputElement>('input').forEach(input=>fields.append(input.name,input.value));
  dom.window.close();return fields;
};
it('composes dedicated owner consent UI and one approve/deny through synthetic local Auth HTTP for both fixed clients',async()=>{
  await fixture(async({state,request})=>{
    for(const [mode,decision] of [['batch','approve'],['scheduled','deny']] as const){
      const page=await request('/auth/reviewer-consent?authorization_id='+(mode==='batch'?batchAuthorization:scheduledAuthorization));
      expect(page.status).toBe(200);expect(page.headers.get('cache-control')).toBe('private, no-store');
      expect(page.headers.get('referrer-policy')).toBe('same-origin');
      const cookie=page.headers.get('set-cookie')!;
      expect(cookie).toMatch(/^__Host-reviewer-consent=/);expect(cookie).toContain('HttpOnly');
      expect(cookie).toContain('Secure');expect(cookie).toContain('SameSite=Strict');
      const html=await page.text();expect(html).not.toContain(state.token);expect(html).not.toContain('synthetic-code');
      expect(html).toContain('&lt;img src=evil&gt;');const dom=new JSDOM(html);expect(dom.window.document.querySelector('img')).toBeNull();dom.window.close();
      const result=await request('/auth/reviewer-consent',{method:'POST',headers:{origin,cookie:cookie.split(';')[0]!,
        'content-type':'application/x-www-form-urlencoded','sec-fetch-site':'same-origin'},body:form(html,decision)});
      expect(result.status).toBe(303);expect(result.headers.get('location')).toContain('/'+mode+'/callback?');
      expect(result.headers.get('set-cookie')).toContain('Max-Age=0');
    }
    expect(state.calls).toHaveLength(10);
    expect(state.calls.filter(call=>call.method==='POST').map(call=>call.action)).toEqual(['approve','deny']);
  });
},10000);

// The shared fixture reservation models the trusted durable primitive, while
// the separate real-PG tests verify atomicity and persistence across connections.
for(const secondDecision of ['approve','deny'] as const){
  it('dispatches only one consent decision during concurrent approve/'+secondDecision,async()=>{
    await fixture(async({state,request})=>{
      const page=await request('/auth/reviewer-consent?authorization_id='+batchAuthorization),html=await page.text();
      expect(page.status).toBe(200);const cookie=page.headers.get('set-cookie')!.split(';')[0]!;
      const headers={origin,cookie,'content-type':'application/x-www-form-urlencoded'};
      let entered!:()=>void,release!:()=>void;
      const seen=new Promise<void>(resolve=>{entered=resolve;}),held=new Promise<void>(resolve=>{release=resolve;});
      let received=0;state.decisionHook=async()=>{if(++received===1){entered();await held;}};
      const first=request('/auth/reviewer-consent',{method:'POST',headers,body:form(html,'approve')});
      const timeout=setTimeout(()=>entered(),2000);
      try {
        await seen;expect(received).toBe(1);
        const second=await request('/auth/reviewer-consent',{method:'POST',headers,body:form(html,secondDecision)});
        expect(second.status).toBe(503);expect(second.headers.get('set-cookie')).toContain('Max-Age=0');
        expect(state.calls.filter(call=>call.method==='POST')).toHaveLength(1);
        expect(state.reservations.size).toBe(1);
      }finally {clearTimeout(timeout);release();expect((await first).status).toBe(303);}
    });
  },10000);
}
it('retains a decision reservation after the provider receives it but drops the response, denying old-cookie replay and another details GET',async()=>{
  await fixture(async({state,request})=>{
    const page=await request('/auth/reviewer-consent?authorization_id='+batchAuthorization),html=await page.text();
    expect(page.status).toBe(200);const cookie=page.headers.get('set-cookie')!.split(';')[0]!;
    const init={method:'POST',headers:{origin,cookie,'content-type':'application/x-www-form-urlencoded'},body:form(html,'approve')};
    state.decisionHook=async()=>'drop';
    const lost=await request('/auth/reviewer-consent',init);
    expect(lost.status).toBe(502);expect(lost.headers.get('set-cookie')).toContain('Max-Age=0');
    state.decisionHook=undefined;const before=state.calls.length;
    expect((await request('/auth/reviewer-consent',init)).status).toBe(503);
    expect((await request('/auth/reviewer-consent?authorization_id='+batchAuthorization)).status).toBe(503);
    expect(state.calls.slice(before).map(call=>call.path)).toEqual(['/auth/v1/user','/auth/v1/user']);
    expect(state.calls.filter(call=>call.method==='POST')).toHaveLength(1);expect(state.reservations.size).toBe(1);
  });
},10000);
it('fails a POST without the trusted durable reservation primitive before authentication or provider work',async()=>{
  await fixture(async({state,request})=>{
    const page=await request('/auth/reviewer-consent?authorization_id='+batchAuthorization),html=await page.text();
    expect(page.status).toBe(200);const cookie=page.headers.get('set-cookie')!.split(';')[0]!;state.calls.length=0;
    expect((await request('/auth/reviewer-consent',{method:'POST',headers:{origin,cookie,'content-type':'application/x-www-form-urlencoded'},body:form(html,'approve')})).status).toBe(503);
    expect(state.calls).toHaveLength(0);
  },{reserve:false});
},10000);

it('rejects non-contract success statuses and empty upstream chunks, cancels aborted reads, and enforces the upstream JSON byte cap',async()=>{
  await expect(readReviewerConsentJson(new Response('true',{status:201,headers:{'content-type':'application/json'}}),new AbortController().signal)).rejects.toThrow();
  const empty=new Response(new ReadableStream<Uint8Array>({start(controller){controller.enqueue(new Uint8Array());controller.enqueue(new TextEncoder().encode('true'));controller.close();}}),{headers:{'content-type':'application/json'}});
  await expect(readReviewerConsentJson(empty,new AbortController().signal)).rejects.toThrow();
  let cancelled=false;const controller=new AbortController();controller.abort();
  const blocked=new Response(new ReadableStream<Uint8Array>({cancel(){cancelled=true;}}),{headers:{'content-type':'application/json'}});
  await expect(readReviewerConsentJson(blocked,controller.signal)).rejects.toThrow();expect(cancelled).toBe(true);
  await expect(readReviewerConsentJson(new Response(JSON.stringify({large:'x'.repeat(32768)}),{headers:{'content-type':'application/json'}}),new AbortController().signal)).rejects.toThrow();
});

const sdk=vi.hoisted(()=>({create:vi.fn(),getSession:vi.fn(),getUser:vi.fn(),profile:vi.fn(),getAll:vi.fn(()=>[]),set:vi.fn()}));
vi.mock('@/lib/supabase/server',()=>({createSupabaseServerClient:sdk.create}));
vi.mock('@supabase/ssr',()=>({createServerClient:sdk.create}));
vi.mock('next/headers',()=>({cookies:async()=>({getAll:sdk.getAll,set:sdk.set})}));
vi.mock('@/lib/auth/profile-store',()=>({getProfileStore:sdk.profile}));
it('keeps the actual production route OFF without constructing Auth and verifies the exact captured ordinary cookie token when explicitly configured',async()=>{
  const {GET}=await import('../../app/auth/reviewer-consent/route');
  const originalFetch=globalThis.fetch;
  try {
    vi.stubEnv('REVIEW_MCP_CONSENT','off');
    const off=await GET(new Request(origin+'/auth/reviewer-consent?authorization_id='+batchAuthorization));
    expect(off.status).toBe(503);expect(sdk.create).not.toHaveBeenCalled();expect(sdk.profile).not.toHaveBeenCalled();
    const env:Record<string,string>={REVIEW_MCP_CONSENT:'on',REVIEW_MCP_CONSENT_ORIGIN:origin,REVIEW_MCP_CONSENT_OWNER_SUB:owner,
      REVIEW_MCP_CONSENT_SCOPES:'["openid"]',REVIEW_MCP_BATCH_CLIENT_ID:clients[0].id,REVIEW_MCP_BATCH_CALLBACK_URL:clients[0].callback,
      REVIEW_MCP_SCHEDULED_CLIENT_ID:clients[1].id,REVIEW_MCP_SCHEDULED_CALLBACK_URL:clients[1].callback,
      NEXT_PUBLIC_SUPABASE_URL:new URL(issuer).origin,NEXT_PUBLIC_SUPABASE_ANON_KEY:'synthetic-publishable'};
    for(const [name,value] of Object.entries(env))vi.stubEnv(name,value);
    const captured=token();sdk.getSession.mockResolvedValue({data:{session:{access_token:captured}},error:null});
    sdk.getUser.mockResolvedValue({data:{user:{id:owner}},error:null});
    sdk.create.mockReturnValue({auth:{getSession:sdk.getSession,getUser:sdk.getUser}});
    let calls=0;globalThis.fetch=async(input,init)=>{
      calls++;
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer '+captured);
      expect(init?.redirect).toBe('manual');
      if(calls===1){expect(String(input)).toBe(new URL(issuer).origin+'/rest/v1/rpc/review_mcp_consent_bound');
        expect(JSON.parse(String(init?.body))).toEqual({p_authorization_id:batchAuthorization,p_expected_clients:clients});
        return new Response('true',{headers:{'content-type':'application/json'}});}
      expect(String(input)).toBe(issuer+'/oauth/authorizations/'+batchAuthorization);
      return new Response(JSON.stringify({authorization_id:batchAuthorization,redirect_uri:clients[0].callback,
        client:{id:clients[0].id,name:'Owned fixture'},user:{id:owner},scope:'openid'}),{headers:{'content-type':'application/json'}});
    };
    const active=await GET(new Request(origin+'/auth/reviewer-consent?authorization_id='+batchAuthorization));
    expect(active.status).toBe(200);expect(sdk.getUser).toHaveBeenCalledTimes(1);expect(sdk.getUser).toHaveBeenCalledWith(captured);
    expect(calls).toBe(2);expect(sdk.profile).not.toHaveBeenCalled();
    vi.stubEnv('REVIEW_MCP_CONSENT_SCOPES','invalid');
    expect((await GET(new Request(origin+'/auth/reviewer-consent?authorization_id='+batchAuthorization))).status).toBe(503);
    expect(sdk.create).toHaveBeenCalledTimes(1);expect(calls).toBe(2);
  }finally {globalThis.fetch=originalFetch;vi.unstubAllEnvs();}
});

it('requires fresh authoritative binding before every details GET, including POST, and stays unavailable without the trusted primitive',async()=>{
  let calls=0;
  const missing=createReviewerConsentHandler(configuration,{loadSession:async()=>{calls++;return {userId:owner,accessToken:token()};},
    fetch:async()=>{calls++;throw Error('must not reach provider');}});
  expect((await missing(new Request(origin+'/auth/reviewer-consent?authorization_id='+batchAuthorization))).status).toBe(503);
  expect(calls).toBe(0);
  await fixture(async({state,request})=>{
    state.bindingAllowed=false;
    expect((await request('/auth/reviewer-consent?authorization_id='+batchAuthorization)).status).toBe(503);
    expect(state.calls.map(call=>call.path)).toEqual(['/auth/v1/user']);
    state.bindingAllowed=true;
    const page=await request('/auth/reviewer-consent?authorization_id='+batchAuthorization),html=await page.text();
    expect(page.status).toBe(200);const cookie=page.headers.get('set-cookie')!.split(';')[0]!;
    state.bindingAllowed=false;state.calls.length=0;
    expect((await request('/auth/reviewer-consent',{method:'POST',headers:{origin,cookie,'content-type':'application/x-www-form-urlencoded'},body:form(html,'approve')})).status).toBe(503);
    expect(state.calls.map(call=>call.path)).toEqual(['/auth/v1/user']);
    expect(state.bindingChecks).toBe(3);
  });
},10000);

it('rejects malformed IDs, unapproved configured scopes and oversized form bodies before Auth work',async()=>{
  let calls=0;
  const bad=createReviewerConsentHandler({...configuration,clients:clients.map(client=>({...client,scopes:['email']}))},{
    authorizeBinding:async()=>true,loadSession:async()=>{calls++;return {userId:owner,accessToken:token()};},fetch:async()=>{calls++;throw Error('no upstream');}});
  expect((await bad(new Request(origin+'/auth/reviewer-consent?authorization_id='+batchAuthorization))).status).toBe(503);
  expect(calls).toBe(0);
  for(const callback of ['https://client.example/'+ 'é'.repeat(1024),'https://client.example/callback?unexpected=value','https://client.example:443/callback','https://client.example/'+ 'a'.repeat(2048)]){
    const invalid=createReviewerConsentHandler({...configuration,clients:[{...clients[0],callback},clients[1]]},{
      authorizeBinding:async()=>true,loadSession:async()=>{calls++;return {userId:owner,accessToken:token()};},fetch:async()=>{calls++;throw Error('no upstream');}});
    expect((await invalid(new Request(origin+'/auth/reviewer-consent?authorization_id='+batchAuthorization))).status).toBe(503);
  }
  expect(calls).toBe(0);
  await fixture(async({state,request})=>{
    for(const id of ['short','A'.repeat(31),'A'.repeat(33),'A'.repeat(31)+'_']){
      expect((await request('/auth/reviewer-consent?authorization_id='+id)).status).toBe(400);
    }
    expect(state.calls).toHaveLength(0);
    const page=await request('/auth/reviewer-consent?authorization_id='+batchAuthorization),html=await page.text();
    const cookie=page.headers.get('set-cookie')!.split(';')[0]!,fields=form(html,'approve');fields.set('nonce','A'.repeat(4097));
    state.calls.length=0;
    expect((await request('/auth/reviewer-consent',{method:'POST',headers:{origin,cookie,'content-type':'application/x-www-form-urlencoded'},body:fields})).status).toBe(413);
    expect(state.calls).toHaveLength(0);
  });
},10000);

it('caps the actual route-owned SDK user response before metadata parsing or any binding/details call while preserving SSR cookies',async()=>{
  const {GET}=await import('../../app/auth/reviewer-consent/route');
  const originalFetch=globalThis.fetch,captured=token();let fetches=0,parsedUser=false;
  sdk.create.mockReset();sdk.getAll.mockClear();sdk.set.mockClear();
  try {
    const env:Record<string,string>={REVIEW_MCP_CONSENT:'on',REVIEW_MCP_CONSENT_ORIGIN:origin,REVIEW_MCP_CONSENT_OWNER_SUB:owner,
      REVIEW_MCP_CONSENT_SCOPES:'["openid"]',REVIEW_MCP_BATCH_CLIENT_ID:clients[0].id,REVIEW_MCP_BATCH_CALLBACK_URL:clients[0].callback,
      REVIEW_MCP_SCHEDULED_CLIENT_ID:clients[1].id,REVIEW_MCP_SCHEDULED_CALLBACK_URL:clients[1].callback,
      NEXT_PUBLIC_SUPABASE_URL:new URL(issuer).origin,NEXT_PUBLIC_SUPABASE_ANON_KEY:'synthetic-publishable'};
    for(const [name,value]of Object.entries(env))vi.stubEnv(name,value);
    sdk.create.mockImplementation((_url?:string,_key?:string,options?:{global:{fetch:typeof fetch};cookies:{getAll:()=>unknown;setAll:(value:unknown)=>void}})=>{
      const sdkFetch=options?.global.fetch??globalThis.fetch;
      options?.cookies.getAll();options?.cookies.setAll([{name:'synthetic-rotated-cookie',value:'synthetic',options:{httpOnly:true}}]);
      return {auth:{getSession:async()=>({data:{session:{access_token:captured}},error:null}),getUser:async(value:string)=>{
        expect(value).toBe(captured);
        const answer=await sdkFetch(issuer+'/user',{headers:{authorization:'Bearer '+value}});
        const json=await answer.json();if(!answer.ok)return {data:{user:null},error:json};
        parsedUser=true;return {data:{user:json},error:null};
      }}};
    });
    globalThis.fetch=async(input)=>{
      fetches++;const url=String(input);
      if(url===issuer+'/user')return new Response(JSON.stringify({id:owner,user_metadata:{large:'é'.repeat(17000)}}),{headers:{'content-type':'application/json'}});
      if(url.endsWith('/review_mcp_consent_bound'))return new Response('true',{headers:{'content-type':'application/json'}});
      return new Response(JSON.stringify({authorization_id:batchAuthorization,redirect_uri:clients[0].callback,client:{id:clients[0].id},user:{id:owner},scope:'openid'}),{headers:{'content-type':'application/json'}});
    };
    const result=await GET(new Request(origin+'/auth/reviewer-consent?authorization_id='+batchAuthorization));
    expect(result.status).toBe(403);expect(parsedUser).toBe(false);expect(fetches).toBe(1);
    expect(sdk.getAll).toHaveBeenCalledTimes(1);expect(sdk.set).toHaveBeenCalledWith('synthetic-rotated-cookie','synthetic',{httpOnly:true});
  }finally {globalThis.fetch=originalFetch;vi.unstubAllEnvs();sdk.create.mockReset();}
});

it('never forwards an SDK credential POST to a307/308 redirect target through the route-owned Auth fetch',async()=>{
  let sinkCalls=0;
  const server=http.createServer(async(req,res)=>{
    if(req.url==='/sink'){sinkCalls++;for await(const _part of req){void _part;}res.writeHead(200,{'content-type':'application/json'});res.end('true');}
    else {res.writeHead(Number(req.url?.slice(1)),{location:'/sink','content-type':'application/json'});res.end('{}');}
  });
  try {
    const base=await listen(server);
    for(const status of [307,308]){
      const bounded=consent.createReviewerConsentAuthFetch(fetch,new AbortController().signal);
      const answer=await bounded(base+'/'+status,{method:'POST',body:JSON.stringify({refresh_token:'synthetic-local-only'}),signal:AbortSignal.timeout(2000)});
      expect(answer.status).toBe(408);expect(sinkCalls).toBe(0);
      expect(answer.headers.get('x-tsukimi-auth-rejection')).toBe('local');
    }
  }finally {await close(server);}
},5000);

it('terminates a real installed SDK refresh after one valid provider503 without disguising the provider status or retrying',async()=>{
  const real=await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js');
  const upstream=JSON.stringify({error_code:'owned_provider_unavailable',msg:'Owned provider unavailable'});
  let calls=0,wrapperCalls=0;
  const bounded=consent.createReviewerConsentAuthFetch(async(_input,init)=>{
    calls++;expect(init?.redirect).toBe('manual');
    return new Response(calls===1?upstream:JSON.stringify({error_code:'unexpected_replay',msg:'Unexpected replay'}),{
      status:calls===1?503:408,headers:{'content-type':'application/json'}});
  },new AbortController().signal);
  const counted:typeof fetch=async(input,init)=>{wrapperCalls++;return bounded(input,init);};
  const client=real.createClient(new URL(issuer).origin,'synthetic-publishable',{auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false},global:{fetch:counted}});
  const result=await client.auth.refreshSession({refresh_token:'synthetic-local-refresh'});
  expect(result.error?.name).toBe('AuthApiError');expect(result.error?.code).toBe('reviewer_consent_auth_upstream_failure');
  expect(calls).toBe(1);expect(wrapperCalls).toBe(1);
  const terminal=await consent.createReviewerConsentAuthFetch(async()=>new Response(upstream,{status:503,headers:{'content-type':'application/json'}}),new AbortController().signal)(issuer+'/token');
  expect(terminal.status).toBe(408);expect(terminal.headers.get('x-tsukimi-auth-rejection')).toBe('local');
  expect(terminal.headers.get('x-tsukimi-auth-upstream-status')).toBe('503');
  expect(await terminal.json()).toMatchObject({error_code:'reviewer_consent_auth_upstream_failure',upstream_status:503});
},5000);

it('seals bounded Auth fetch failures before the real installed SDK can retry a refresh and preserves bounded decoded response semantics',async()=>{
  const create=consent.createReviewerConsentAuthFetch;
  const real=await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js');
  let calls=0,cancelled=false;
  const bounded=create(async()=>{calls++;return new Response(new ReadableStream<Uint8Array>({
    start(controller){controller.enqueue(new TextEncoder().encode(JSON.stringify({large:'é'.repeat(17000)})));},cancel(){cancelled=true;}
  }),{headers:{'content-type':'application/json'}});},new AbortController().signal);
  const client=real.createClient(new URL(issuer).origin,'synthetic-publishable',{auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false},global:{fetch:bounded}});
  const refresh=await client.auth.refreshSession({refresh_token:'synthetic-local-refresh'});
  expect(refresh.error?.name).toBe('AuthApiError');expect(refresh.error?.code).toBe('reviewer_consent_auth_response_invalid');
  expect(calls).toBe(1);expect(cancelled).toBe(true);
  const repeated=await bounded(issuer+'/user');expect(repeated.status).toBe(408);expect(calls).toBe(1);
  expect((await repeated.json()).error_code).toBe('reviewer_consent_auth_response_invalid');
  for(const status of [204,205,304]){
    const answer=await create(async()=>new Response(null,{status}),new AbortController().signal)(issuer+'/user');
    expect(answer.status).toBe(status);expect(answer.body).toBeNull();
  }
  const body=JSON.stringify({message:'日本語 😀'}),headers={'content-type':'application/json','content-length':'50','content-encoding':'gzip','transfer-encoding':'chunked','x-owned':'kept'};
  const decoded=await create(async()=>new Response(body,{status:200,headers}),new AbortController().signal)(issuer+'/user');
  expect(await decoded.text()).toBe(body);expect(decoded.headers.get('x-owned')).toBe('kept');
  for(const name of ['content-length','content-encoding','transfer-encoding'])expect(decoded.headers.has(name)).toBe(false);
  const upstream=JSON.stringify({error_code:'owned_upstream_408',msg:'owned upstream response'});
  const original=await create(async()=>new Response(upstream,{status:408,headers:{'content-type':'application/json'}}),new AbortController().signal)(issuer+'/user');
  expect(original.status).toBe(408);expect(await original.text()).toBe(upstream);
  for(const answer of [new Response('<html>no</html>',{headers:{'content-type':'text/html'}}),new Response('{',{headers:{'content-type':'application/json'}}),
    new Response(new Uint8Array([255]),{headers:{'content-type':'application/json'}})]){
    const failed=await create(async()=>answer,new AbortController().signal)(issuer+'/user');
    expect(failed.status).toBe(408);expect((await failed.json()).error_code).toBe('reviewer_consent_auth_response_invalid');
  }
  const aborted=new AbortController();aborted.abort();let abortCalls=0;
  expect((await create(async()=>{abortCalls++;return new Response('true');},aborted.signal)(issuer+'/user')).status).toBe(408);expect(abortCalls).toBe(0);
  let bodyCalls=0;
  expect((await create(async()=>{bodyCalls++;return new Response('true');},new AbortController().signal)(issuer+'/token',{method:'POST',body:'x'.repeat(8193)})).status).toBe(408);expect(bodyCalls).toBe(0);
},5000);

it('blocks managed or foreign sessions, sparse grants and mismatched fixed authorization bindings before a consent mutation',async()=>{
  await fixture(async({state,request})=>{
    for(const patch of [{sub:'00000000-0000-4000-8000-000000000099'},{role:'review_mcp_scheduled_auth'},
      {aud:'https://reviewer.example/mcp'},{client_id:clients[0].id},{is_anonymous:true},{exp:1},{session_id:'missing'}]){
      state.token=token(patch);state.calls.length=0;
      const result=await request('/auth/reviewer-consent?authorization_id='+batchAuthorization);
      expect(result.status).toBe(403);expect(state.calls.every(call=>call.path.endsWith('/user'))).toBe(true);
    }
    state.token=token();
    for(const patch of [{authorization_id:'foreign'},{client:{id:owner}},{user:{id:sessionId}},
      {redirect_uri:'https://client.example/batch/callback/foreign'},{scope:'openid email'}]){
      state.detailsPatch=patch;state.calls.length=0;
      const result=await request('/auth/reviewer-consent?authorization_id='+batchAuthorization);
      expect(result.status).toBe(403);expect(result.headers.get('location')).toBeNull();
      expect(state.calls.filter(call=>call.method==='POST')).toHaveLength(0);
    }
    state.detailsPatch={};state.sparse=true;state.calls.length=0;
    const sparse=await request('/auth/reviewer-consent?authorization_id='+batchAuthorization);
    expect(sparse.status).toBe(409);expect(sparse.headers.get('location')).toBeNull();
    expect(await sparse.text()).toMatch(/existing grant.*reconnect/i);
    expect(state.calls).toHaveLength(2);
  });
},10000);

it('binds an explicit POST nonce to its authorization, verified session and decision, revalidating details before a single mutation',async()=>{
  await fixture(async({state,request})=>{
    const page=await request('/auth/reviewer-consent?authorization_id='+batchAuthorization),html=await page.text();
    const cookie=page.headers.get('set-cookie')!.split(';')[0]!,approve=form(html,'approve');
    const send=(body:URLSearchParams,headers:Record<string,string>={})=>request('/auth/reviewer-consent',{method:'POST',
      headers:{origin,cookie,'content-type':'application/x-www-form-urlencoded','sec-fetch-site':'same-origin',...headers},body});
    for(const headers of [{origin:'https://foreign.example'},{origin:'null'},{origin:''},{'sec-fetch-site':'cross-site'},{cookie:''}] as Record<string,string>[]){
      state.calls.length=0;const result=await send(approve,headers);
      expect(result.status).toBe(403);expect(state.calls).toHaveLength(0);
    }
    for(const [name,value] of [['nonce','foreign'],['authorization_id',scheduledAuthorization],['decision','deny']] as const){
      state.calls.length=0;const bad=new URLSearchParams(approve);bad.set(name,value);
      expect((await send(bad)).status).toBe(403);expect(state.calls.filter(call=>call.method==='POST')).toHaveLength(0);
    }
    state.token=token({session_id:clients[0].id});state.calls.length=0;
    expect((await send(approve)).status).toBe(403);expect(state.calls).toHaveLength(1);
    state.token=token();state.detailsPatch={scope:'openid email'};state.calls.length=0;
    expect((await send(approve)).status).toBe(403);expect(state.calls).toHaveLength(2);
    state.detailsPatch={};state.redirectPatch='https://foreign.example/steal';state.calls.length=0;
    // A rejected provider-details result still consumes this authorization.
    expect((await send(approve)).status).toBe(503);
    const fresh=await request('/auth/reviewer-consent?authorization_id='+scheduledAuthorization),freshHtml=await fresh.text();
    expect(fresh.status).toBe(200);state.calls.length=0;
    const foreign=await request('/auth/reviewer-consent',{method:'POST',headers:{origin,cookie:fresh.headers.get('set-cookie')!.split(';')[0]!,
      'content-type':'application/x-www-form-urlencoded'},body:form(freshHtml,'deny')});
    expect(foreign.status).toBe(502);expect(foreign.headers.get('location')).toBeNull();
    expect(state.calls.filter(call=>call.method==='POST')).toHaveLength(1);
    expect(foreign.headers.get('set-cookie')).toContain('Max-Age=0');
  });
},10000);
