import {createHash,generateKeyPairSync,sign,type KeyObject} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import https from 'node:https';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {createMcpOAuthVerifier,McpOAuthError,type McpOAuthConfig} from './mcp-oauth';

const start=Date.UTC(2026,9,5,12,0,0),subject='11111111-1111-4111-8111-111111111111';
const client='22222222-2222-4222-8222-222222222222';
const config:McpOAuthConfig={issuer:'https://project.supabase.co/auth/v1',
  jwksUrl:'https://project.supabase.co/auth/v1/.well-known/jwks.json',
  resource:'https://review.example.com/mcp/review/batch',clientId:client,ownerSub:subject,requiredScopes:[],expectedTokenRole:'review_mcp_batch_auth'};
const ec=generateKeyPairSync('ec',{namedCurve:'prime256v1'}),rsa=generateKeyPairSync('rsa',{modulusLength:2048});
const ecJwk={...ec.publicKey.export({format:'jwk'}),kid:'ec-owner-key',alg:'ES256',use:'sig',key_ops:['verify']};
const rsaJwk={...rsa.publicKey.export({format:'jwk'}),kid:'rsa-owner-key',alg:'RS256',use:'sig'};
const keys=[ecJwk,rsaJwk];
function claims(now=start):Record<string,unknown>{const seconds=Math.floor(now/1000);return {
  iss:config.issuer,aud:config.resource,sub:subject,client_id:client,iat:seconds,exp:seconds+3600,
  role:config.expectedTokenRole,aal:'aal1',session_id:'33333333-3333-4333-8333-333333333333',email:'',phone:'',is_anonymous:false};}
const encoded=(value:unknown)=>Buffer.from(JSON.stringify(value)).toString('base64url');
function bearer(payload:Record<string,unknown>=claims(),header:Record<string,unknown>={alg:'ES256',kid:ecJwk.kid,typ:'JWT'},
  privateKey:KeyObject=ec.privateKey){
  const input=`${encoded(header)}.${encoded(payload)}`;
  const signature=sign('sha256',Buffer.from(input),header.alg==='ES256'?{key:privateKey,dsaEncoding:'ieee-p1363'}:privateKey);
  return `Bearer ${input}.${signature.toString('base64url')}`;
}
const jwks=(value:unknown={keys})=>new Response(JSON.stringify(value),{headers:{'content-type':'application/json'}});
function fixture(options:{config?:McpOAuthConfig;fetch?:typeof fetch}={}){
  let time=start;
  const request=vi.fn(options.fetch??(async()=>jwks())) as ReturnType<typeof vi.fn<typeof fetch>>;
  const verifier=createMcpOAuthVerifier(options.config??config,{fetch:request,now:()=>time});
  return {verifier,request,advance:(ms:number)=>{time+=ms;},set:(ms:number)=>{time=ms;},token:()=>bearer(claims(time))};
}
async function rejected(work:()=>unknown|Promise<unknown>){
  let failure:unknown;
  try{await work();}catch(error){failure=error;}
  expect(failure).toBeInstanceOf(McpOAuthError);
  expect(String(failure)).toMatch(/^McpOAuthError: (Invalid reviewer OAuth configuration|Reviewer OAuth authentication rejected)$/);
  expect(JSON.stringify(failure)).not.toMatch(/Bearer|SECRET_SENTINEL|supabase\.co|review\.example/);
}
afterEach(()=>vi.useRealTimers());

describe('inert private reviewer OAuth authentication',()=>{
  it('constructs without I/O and snapshots immutable explicit authorization policy',()=>{
    const requested=['openid'],source={...config,requiredScopes:requested},f=fixture({config:source});
    requested.push('email');source.ownerSub='44444444-4444-4444-8444-444444444444';
    expect(f.request).not.toHaveBeenCalled();
    expect(f.verifier.requiredScopes).toEqual(['openid']);
    expect(f.verifier.protectedMetadata).toEqual({resource:config.resource,authorization_servers:[config.issuer],scopes_supported:['openid']});
    expect(Object.isFrozen(f.verifier.requiredScopes)).toBe(true);
    expect(Object.isFrozen(f.verifier.protectedMetadata)).toBe(true);
    expect(Object.isFrozen(f.verifier.protectedMetadata.authorization_servers)).toBe(true);
  });
  it('advertises every explicitly required scope alongside the requested OpenID identity scope',()=>{
    const f=fixture({config:{...config,requiredScopes:['email','profile']}});
    expect(f.verifier.protectedMetadata.scopes_supported).toEqual(['openid','email','profile']);
    expect(Object.isFrozen(f.verifier.protectedMetadata.scopes_supported)).toBe(true);
    expect(f.request).not.toHaveBeenCalled();
  });
  it('requires mandatory private role configuration without an authenticated or privileged fallback',async()=>{
    const {expectedTokenRole:_role,...missing}=config;
    const request=vi.fn();await rejected(()=>createMcpOAuthVerifier(missing as McpOAuthConfig,{fetch:request}));
    for(const value of [undefined,null,['review_mcp_batch_auth'],'authenticated','anon','service_role',
      'cursor_batch_reviewer','grok_second_pass','postgres','review_mcp_unknown_auth','review_mcp_batch_auth ']){
      await rejected(()=>createMcpOAuthVerifier({...config,expectedTokenRole:value} as unknown as McpOAuthConfig,{fetch:request}));
    }
    expect(request).not.toHaveBeenCalled();
  });
  it('binds each genuine signed token to its explicit private role without exporting the role',async()=>{
    for(const role of ['review_mcp_batch_auth','review_mcp_scheduled_auth'] as const){
      const source:McpOAuthConfig={...config,expectedTokenRole:role};
      const f=fixture({config:source as McpOAuthConfig});
      source.expectedTokenRole=role==='review_mcp_batch_auth'?'review_mcp_scheduled_auth':'review_mcp_batch_auth';
      const token=bearer({...claims(),role});
      expect(await f.verifier.verifyBearer(token)).toEqual({subject,clientId:client,audience:config.resource});
      expect(Object.keys(await f.verifier.verifyBearerSession(token)).sort()).toEqual(
        ['audience','clientId','expiresAt','issuedAt','sessionId','subject']);
      expect(f.request).toHaveBeenCalledTimes(1);
    }
  });
  it('rejects authenticated, privileged, swapped and malformed signed roles before key lookup',async()=>{
    const f=fixture({config:{...config,expectedTokenRole:'review_mcp_batch_auth'} as McpOAuthConfig});
    for(const role of ['authenticated','anon','service_role','review_mcp_scheduled_auth',
      ['review_mcp_batch_auth'],null,undefined]){
      await rejected(()=>f.verifier.verifyBearerSession(bearer({...claims(),role})));
    }
    expect(f.request).not.toHaveBeenCalled();
  });
  it.each([
    {issuer:'http://project.supabase.co/auth/v1'},
    {issuer:config.issuer+'/'},
    {issuer:'https://SECRET_SENTINEL@project.supabase.co/auth/v1'},
    {jwksUrl:'https://other.example.com/auth/v1/.well-known/jwks.json'},
    {jwksUrl:config.jwksUrl+'?SECRET_SENTINEL=1'},
    {resource:'http://review.example.com/mcp/review/batch'},
    {resource:config.resource+'#fragment'},
    {clientId:['22222222-2222-4222-8222-222222222222']},
    {ownerSub:'not-an-immutable-UUID'},
    {requiredScopes:undefined},
    {requiredScopes:['openid','openid']},
    {requiredScopes:['openid SECRET_SENTINEL']},
    {requiredScopes:Array(9).fill('openid')},
  ])('rejects invalid trusted configuration before fetching: %j',async patch=>{
    const request=vi.fn();await rejected(()=>createMcpOAuthVerifier({...config,...patch} as McpOAuthConfig,{fetch:request}));
    expect(request).not.toHaveBeenCalled();
  });
  it('verifies genuine P-256 and RSA signatures and returns only the private resolved principal',async()=>{
    const f=fixture(),expected={subject,clientId:client,audience:config.resource};
    expect(await f.verifier.verifyBearer(bearer())).toEqual(expected);
    expect(await f.verifier.verifyBearer(bearer(claims(),{alg:'RS256',kid:rsaJwk.kid},rsa.privateKey))).toEqual(expected);
    expect(f.request).toHaveBeenCalledTimes(1);
  });
  it('returns only verified private session bindings through one validation path while masking public output',async()=>{
    const f=fixture(),session=await f.verifier.verifyBearerSession(bearer());
    expect(session).toEqual({subject,clientId:client,audience:config.resource,
      sessionId:'33333333-3333-4333-8333-333333333333',issuedAt:start/1000,expiresAt:start/1000+3600});
    expect(Object.isFrozen(session)).toBe(true);expect(f.request).toHaveBeenCalledTimes(1);
    const publicPrincipal=await f.verifier.verifyBearer(bearer());
    expect(Object.keys(publicPrincipal).sort()).toEqual(['audience','clientId','subject']);
    expect(Object.isFrozen(publicPrincipal)).toBe(true);expect(f.request).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(session)).not.toMatch(/Bearer|email|phone|scope|signature|SECRET_SENTINEL/);
  });
  it('refuses unverified or ineligible session fields before exporting any session authority',async()=>{
    const f=fixture();
    for(const patch of [{session_id:['33333333-3333-4333-8333-333333333333']},{session_id:'SECRET_SENTINEL'},
      {iat:String(start/1000)},{exp:start/1000},{client_id:subject},{aud:'authenticated'}]){
      await rejected(()=>f.verifier.verifyBearerSession(bearer({...claims(),...patch})));
    }
    expect(f.request).not.toHaveBeenCalled();
    await rejected(()=>f.verifier.verifyBearerSession(bearer(claims(),{alg:'ES256',kid:ecJwk.kid},
      generateKeyPairSync('ec',{namedCurve:'prime256v1'}).privateKey)));
    expect(f.request).toHaveBeenCalledTimes(1);
  });
  it('requires exact identity and audience bindings before any key lookup',async()=>{
    const f=fixture();
    for(const patch of [{iss:config.issuer+'/'},{aud:'authenticated'},{aud:[config.resource,'other']},
      {client_id:subject},{sub:client},{role:'service_role'},{is_anonymous:true},{session_id:[]},{aal:'aal3'},
      {email:'x'.repeat(321)},{phone:'x'.repeat(33)}])await rejected(()=>f.verifier.verifyBearer(bearer({...claims(),...patch})));
    expect(f.request).not.toHaveBeenCalled();
  });
  it('rejects tampering and another private key without exposing token or native errors',async()=>{
    const f=fixture();await f.verifier.verifyBearer(bearer());
    const input=bearer().split(' ')[1]!.split('.');input[1]=encoded({...claims(),email:'SECRET_SENTINEL'});
    await rejected(()=>f.verifier.verifyBearer(`Bearer ${input.join('.')}`));
    await rejected(()=>f.verifier.verifyBearer(bearer(claims(),{alg:'ES256',kid:ecJwk.kid},generateKeyPairSync('ec',{namedCurve:'prime256v1'}).privateKey)));
    expect(f.request).toHaveBeenCalledTimes(1);
  });
  it('rejects malformed compact tokens and algorithm/network selectors before fetching',async()=>{
    const f=fixture(),good=bearer();
    for(const value of [undefined,'',good+' ',good.replace('Bearer ','Bearer  '),good.replace('Bearer ','Basic '),
      'Bearer a.b.c','Bearer '+'.'.repeat(8193),good.replace(/.$/,'='),good+'\n'])await rejected(()=>f.verifier.verifyBearer(value));
    for(const header of [{alg:'none',kid:ecJwk.kid},{alg:'HS256',kid:ecJwk.kid},{alg:'ES384',kid:ecJwk.kid},
      {alg:'ES256'},{alg:'ES256',kid:['ec-owner-key']},{alg:'ES256',kid:'x'.repeat(129)},
      {alg:'ES256',kid:ecJwk.kid,jku:'https://SECRET_SENTINEL.example/jwks'},
      {alg:'ES256',kid:ecJwk.kid,x5u:'https://SECRET_SENTINEL.example/key'},
      {alg:'ES256',kid:ecJwk.kid,crit:['b64'],b64:false}]){
      const unsigned=`Bearer ${encoded(header)}.${encoded(claims())}.${Buffer.alloc(64).toString('base64url')}`;
      await rejected(()=>f.verifier.verifyBearer(unsigned));
    }
    expect(f.request).not.toHaveBeenCalled();
  });
  it('enforces a strict one-hour lifetime and arrived not-before while allowing only 30 seconds of iat drift',async()=>{
    const f=fixture(),seconds=start/1000;
    for(const patch of [{exp:seconds},{exp:seconds-1},{exp:seconds+3601},{iat:seconds+31},
      {iat:seconds-1},{iat:String(seconds)},{exp:Infinity},{nbf:seconds+1},{nbf:String(seconds)},
      {iat:seconds+3600},{exp:0}])await rejected(()=>f.verifier.verifyBearer(bearer({...claims(),...patch})));
    expect(f.request).not.toHaveBeenCalled();
    expect(await f.verifier.verifyBearer(bearer({...claims(),iat:seconds+30,nbf:seconds}))).toEqual({subject,clientId:client,audience:config.resource});
  });
  it('rejects array-coerced JOSE and assurance values before key lookup',async()=>{
    const f=fixture();
    await rejected(()=>f.verifier.verifyBearer(bearer({...claims(),aal:['aal1']})));
    await rejected(()=>f.verifier.verifyBearer(bearer(claims(),{alg:'ES256',kid:ecJwk.kid,typ:['JWT']})));
    const header={alg:['ES256'],kid:ecJwk.kid};
    await rejected(()=>f.verifier.verifyBearer(`Bearer ${encoded(header)}.${encoded(claims())}.${Buffer.alloc(64).toString('base64url')}`));
    expect(f.request).not.toHaveBeenCalled();
  });
  it('rechecks token expiry after signing-key acquisition before returning a principal',async()=>{
    const f=fixture({fetch:async()=>{f.advance(2000);return jwks();}});
    await rejected(()=>f.verifier.verifyBearer(bearer({...claims(),exp:start/1000+1})));
    expect(f.request).toHaveBeenCalledTimes(1);
  });
  it('distinguishes explicit no-token-scope policy from signed required scopes without granting app privileges',async()=>{
    const noScopes=fixture();expect(await noScopes.verifier.verifyBearer(bearer())).toMatchObject({subject});
    const strict=fixture({config:{...config,requiredScopes:['openid','email']}});
    await rejected(()=>strict.verifier.verifyBearer(bearer()));
    await rejected(()=>strict.verifier.verifyBearer(bearer({...claims(),scope:'openid profile'})));
    await rejected(()=>strict.verifier.verifyBearer(bearer({...claims(),scope:['openid','email']})));
    expect(strict.request).not.toHaveBeenCalled();
    expect(await strict.verifier.verifyBearer(bearer({...claims(),scope:'profile email openid'}))).toMatchObject({subject});
    await rejected(()=>noScopes.verifier.verifyBearer(bearer({...claims(),scope:3})));
  });
  it('fetches only the trusted key URL without credentials, redirects or caller-selected addresses',async()=>{
    const f=fixture();await f.verifier.verifyBearer(bearer());
    const [url,options]=f.request.mock.calls[0]!;
    expect(url).toBe(config.jwksUrl);expect(options).toMatchObject({method:'GET',redirect:'error',credentials:'omit',headers:{accept:'application/json, application/jwk-set+json'}});
    expect(options?.signal).toBeInstanceOf(AbortSignal);expect(options).not.toHaveProperty('body');
    expect(options?.headers).not.toHaveProperty('authorization');
  });
  it.each([
    {keys:[]},{keys:Array(9).fill(ecJwk)},{keys:[ecJwk,{...ecJwk}]},
    {keys:[{...ecJwk,d:'SECRET_SENTINEL'}]},{keys:[{...ecJwk,x5u:'https://SECRET_SENTINEL.example'}]},
    {keys:[{...ecJwk,key_ops:['sign','verify']}]},{keys:[{...ecJwk,alg:'RS256'}]},
    {keys:[{...ecJwk,crv:'P-384'}]},{keys:[{...ecJwk,use:'enc'}]},
    {keys:[{...rsaJwk,e:'Aw'}]},{keys:[{...ecJwk,x:'x'.repeat(8192)}]},
    {keys:[rsaJwk],extra:'SECRET_SENTINEL'},
  ])('rejects unsafe or ambiguous public JWKS: %j',async value=>{
    const f=fixture({fetch:async()=>jwks(value)});await rejected(()=>f.verifier.verifyBearer(bearer()));
    expect(f.request).toHaveBeenCalledTimes(1);
  });
  it('rejects wrong status, content type, invalid UTF-8 and declared or streamed excess bytes',async()=>{
    const answers=[()=>new Response('SECRET_SENTINEL',{status:302,headers:{location:'https://SECRET_SENTINEL.example'}}),
      ()=>new Response(JSON.stringify({keys}),{headers:{'content-type':'text/plain'}}),
      ()=>new Response(new Uint8Array([0xff]),{headers:{'content-type':'application/json'}}),
      ()=>new Response(JSON.stringify({keys}),{headers:{'content-type':'application/json','content-length':'65537'}}),
      ()=>new Response(JSON.stringify({keys})+' '.repeat(65536),{headers:{'content-type':'application/json'}})];
    for(const answer of answers){const f=fixture({fetch:async()=>answer()});await rejected(()=>f.verifier.verifyBearer(bearer()));expect(f.request).toHaveBeenCalledTimes(1);}
    const text=JSON.stringify({keys});const exact=fixture({fetch:async()=>new Response(text+' '.repeat(65536-Buffer.byteLength(text)),{headers:{'content-type':'application/jwk-set+json'}})});
    expect(await exact.verifier.verifyBearer(bearer())).toMatchObject({subject});
  });
  it('bounds stalled fetch and streamed body under the same eight-second deadline',async()=>{
    vi.useFakeTimers();let fetchSignal:AbortSignal|undefined,cancelled=false;
    const stalled=fixture({fetch:async(_url,options)=>{fetchSignal=options?.signal??undefined;return await new Promise<Response>(()=>{});}});
    const fetchAnswer=rejected(()=>stalled.verifier.verifyBearer(bearer()));await vi.advanceTimersByTimeAsync(8001);await fetchAnswer;
    expect(fetchSignal?.aborted).toBe(true);
    const body=fixture({fetch:async()=>new Response(new ReadableStream<Uint8Array>({cancel(){cancelled=true;}}),{headers:{'content-type':'application/json'}})});
    const bodyAnswer=rejected(()=>body.verifier.verifyBearer(bearer()));await vi.advanceTimersByTimeAsync(8001);await bodyAnswer;expect(cancelled).toBe(true);
  });
  it('rejects zero-byte streamed chunks instead of allowing an unbounded microtask loop',async()=>{
    let reads=0,cancelled=false;
    const f=fixture({fetch:async()=>new Response(new ReadableStream<Uint8Array>({pull(controller){
      reads++;if(reads<4)controller.enqueue(new Uint8Array());
      else{controller.enqueue(Buffer.from(JSON.stringify({keys})));controller.close();}
    },cancel(){cancelled=true;}}),{headers:{'content-type':'application/json'}})});
    await rejected(()=>f.verifier.verifyBearer(bearer()));expect(reads).toBeLessThan(4);expect(cancelled).toBe(true);
  });
  it('coalesces concurrent cold and unknown-key refreshes',async()=>{
    let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
    const f=fixture({fetch:async()=>{await gate;return jwks();}});
    const answers=Promise.all(Array.from({length:20},()=>f.verifier.verifyBearer(bearer())));
    // Attach the rejection observer before checking the implementation's I/O.
    const observed=answers.catch(error=>error);await Promise.resolve();
    try{expect(f.request).toHaveBeenCalledTimes(1);}finally{release();}
    const values=await observed;expect(Array.isArray(values)).toBe(true);
    expect((values as {subject:string}[]).every(value=>value.subject===subject)).toBe(true);
    f.advance(300000);const absent=bearer(claims(start+300000),{alg:'ES256',kid:'unknown-key'});
    await Promise.all(Array.from({length:20},()=>rejected(()=>f.verifier.verifyBearer(absent))));expect(f.request).toHaveBeenCalledTimes(2);
  });
  it('keeps valid keys for 24 hours and negative lookups cannot force extra refreshes inside five minutes',async()=>{
    const f=fixture();await f.verifier.verifyBearer(f.token());
    const unknown=()=>bearer(claims(start+300000),{alg:'ES256',kid:'unknown-key'});
    await rejected(()=>f.verifier.verifyBearer(unknown()));expect(f.request).toHaveBeenCalledTimes(1);
    f.advance(300000);await rejected(()=>f.verifier.verifyBearer(unknown()));expect(f.request).toHaveBeenCalledTimes(2);
    await rejected(()=>f.verifier.verifyBearer(unknown()));expect(f.request).toHaveBeenCalledTimes(2);
    f.advance(23*3600000);await f.verifier.verifyBearer(f.token());expect(f.request).toHaveBeenCalledTimes(2);
    f.advance(3600000);await f.verifier.verifyBearer(f.token());expect(f.request).toHaveBeenCalledTimes(3);
  });
  it('counts failures and misses toward four daily fetch attempts with no automatic replay',async()=>{
    const f=fixture({fetch:async()=>{throw Error('SECRET_SENTINEL native URL/token failure');}});
    for(let i=0;i<4;i++){await rejected(()=>f.verifier.verifyBearer(f.token()));f.advance(300000);}
    expect(f.request).toHaveBeenCalledTimes(4);
    f.advance(3600000);await rejected(()=>f.verifier.verifyBearer(f.token()));expect(f.request).toHaveBeenCalledTimes(4);
    f.set(Date.UTC(2026,9,6,0,0,0));await rejected(()=>f.verifier.verifyBearer(f.token()));expect(f.request).toHaveBeenCalledTimes(5);
  });
  it('does not fall back to expired keys when the refresh allowance is exhausted',async()=>{
    let successes=true;const f=fixture({fetch:async()=>{if(!successes)throw Error('SECRET_SENTINEL');return jwks();}});
    await f.verifier.verifyBearer(f.token());successes=false;f.set(Date.UTC(2026,9,6,0,0,0));
    for(let i=0;i<4;i++){await rejected(()=>f.verifier.verifyBearer(bearer(claims(Date.UTC(2026,9,6,0,i*5,0)),{alg:'ES256',kid:'unknown-key'})));f.advance(300000);}
    expect(f.request).toHaveBeenCalledTimes(5);
    f.set(start+24*3600000+1);await rejected(()=>f.verifier.verifyBearer(f.token()));expect(f.request).toHaveBeenCalledTimes(5);
  });
  it('uses a real owned TLS endpoint with certificate verification and no token forwarding',async()=>{
    const directory=mkdtempSync(join(tmpdir(),'tsukimi-mcp-oauth-')),key=join(directory,'key.pem'),cert=join(directory,'cert.pem');
    let server:https.Server|undefined;
    try{
      execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-days','1','-subj','/CN=project.supabase.co','-addext','subjectAltName=DNS:project.supabase.co'],
        {timeout:5000,stdio:'ignore',env:{PATH:'/usr/bin:/bin:/opt/homebrew/bin',LANG:'C',LC_ALL:'C'}});
      const certificate=readFileSync(cert),requests:{path:string;authorization:string|undefined}[]=[];
      server=https.createServer({key:readFileSync(key),cert:certificate},(request,response)=>{
        requests.push({path:request.url!,authorization:request.headers.authorization});response.writeHead(200,{'content-type':'application/json'});response.end(JSON.stringify({keys}));
      });
      await new Promise<void>((resolve,reject)=>{server!.once('error',reject);server!.listen(0,'127.0.0.1',resolve);});
      const port=(server.address() as {port:number}).port;
      const transport=(ca:Buffer|undefined):typeof fetch=>async(input,options)=>await new Promise<Response>((resolve,reject)=>{
        expect(input).toBe(config.jwksUrl);const request=https.request({hostname:'127.0.0.1',port,servername:'project.supabase.co',
          path:new URL(String(input)).pathname,ca,rejectUnauthorized:true,method:'GET',signal:options?.signal??undefined},response=>{
          const chunks:Buffer[]=[];response.on('data',(chunk:Buffer)=>chunks.push(chunk));response.once('error',reject);
          response.once('end',()=>resolve(new Response(Buffer.concat(chunks),{status:response.statusCode,headers:{'content-type':'application/json'}})));
        });request.once('error',reject);request.end();
      });
      expect(await fixture({fetch:transport(certificate)}).verifier.verifyBearer(bearer())).toMatchObject({subject});
      await rejected(()=>fixture({fetch:transport(undefined)}).verifier.verifyBearer(bearer()));
      expect(requests).toEqual([{path:'/auth/v1/.well-known/jwks.json',authorization:undefined}]);
      expect(createHash('sha256').update(certificate).digest('hex')).toHaveLength(64);
    }finally{
      if(server){server.closeAllConnections();await new Promise<void>(resolve=>server!.close(()=>resolve()));}
      rmSync(directory,{recursive:true,force:true});
    }
  },10000);
});
