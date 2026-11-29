import {renderReviewerOAuthConsent} from '@/components/auth/reviewer-oauth-consent';

export interface VerifiedReviewerConsentSession {userId:string;accessToken:string}
export interface ReviewerConsentDependencies {
  loadSession:(signal:AbortSignal)=>Promise<VerifiedReviewerConsentSession|null>;
  authorizeBinding?:(proof:ReviewerConsentBindingProof,signal:AbortSignal)=>Promise<boolean>;
  reserveDecision?:(proof:ReviewerConsentDecisionProof,signal:AbortSignal)=>Promise<boolean>;
  fetch?:typeof fetch;
  now?:()=>number;
}
export interface ReviewerConsentClient {mode:'batch'|'scheduled';id:string;callback:string;scopes:readonly string[]}
export interface ReviewerConsentConfiguration {origin:string;issuer:string;ownerSub:string;apiKey:string;clients:readonly ReviewerConsentClient[]}
export interface ReviewerConsentBindingProof {
  authorizationId:string;session:{userId:string;sessionId:string;accessToken:string};clients:readonly ReviewerConsentClient[];
}
export interface ReviewerConsentDecisionProof extends ReviewerConsentBindingProof {nonceSha256:string}
const cookieName='__Host-reviewer-consent',path='/auth/reviewer-consent',maxBody=32768,nonceAge=300000;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const authorizationId=/^[A-Za-z0-9]{32}$/,noncePattern=/^[A-Za-z0-9_-]{43}$/;
const nativeCallback=/^https:\/\/[a-z0-9][a-z0-9.-]*(\/[A-Za-z0-9/_~.-]*)?$/;
const utf8Bytes=(value:string)=>new TextEncoder().encode(value).byteLength;
const object=(value:unknown):value is Record<string,unknown>=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const keys=(value:Record<string,unknown>,expected:readonly string[])=>Object.keys(value).length===expected.length&&expected.every(key=>Object.hasOwn(value,key));
function safeUrl(value:unknown):URL|null{
  if(typeof value!=='string'||value.length>2048||/[\x00-\x20\x7f]/.test(value))return null;
  try {const url=new URL(value);return url.protocol==='https:'&&!url.username&&!url.password&&!url.hash?url:null;}catch {return null;}
}
function configuration(value:unknown):ReviewerConsentConfiguration|null{
  if(!object(value)||!keys(value,['origin','issuer','ownerSub','apiKey','clients']))return null;
  const origin=safeUrl(value.origin),issuer=safeUrl(value.issuer);
  if(!origin||origin.origin!==value.origin||!issuer||issuer.search||issuer.pathname!=='/auth/v1'||
    typeof value.ownerSub!=='string'||!uuid.test(value.ownerSub)||typeof value.apiKey!=='string'||
    !/^[\x21-\x7e]{1,4096}$/.test(value.apiKey)||!Array.isArray(value.clients)||value.clients.length!==2)return null;
  const clients:ReviewerConsentClient[]=[];
  for(const item of value.clients){
    if(!object(item)||!keys(item,['mode','id','callback','scopes'])||!['batch','scheduled'].includes(String(item.mode))||
      typeof item.id!=='string'||!uuid.test(item.id)||typeof item.callback!=='string'||!safeUrl(item.callback)||
      !nativeCallback.test(item.callback)||utf8Bytes(item.callback)>2048||!Array.isArray(item.scopes)||item.scopes.length!==1||item.scopes[0]!=='openid')return null;
    clients.push({mode:item.mode as ReviewerConsentClient['mode'],id:item.id,callback:item.callback as string,scopes:[...item.scopes]});
  }
  if(new Set(clients.map(client=>client.id)).size!==2||new Set(clients.map(client=>client.mode)).size!==2)return null;
  if(utf8Bytes(JSON.stringify({p_authorization_id:'A'.repeat(32),p_expected_clients:clients,p_nonce_sha256:'a'.repeat(64)}))>8192)return null;
  return Object.freeze({origin:value.origin as string,issuer:value.issuer as string,ownerSub:value.ownerSub,apiKey:value.apiKey,clients});
}
function response(status:number,text:string,extra:HeadersInit={},html=false){
  const headers=new Headers({'content-type':html?'text/html; charset=utf-8':'text/plain; charset=utf-8','cache-control':'private, no-store',
    'referrer-policy':html?'same-origin':'no-referrer','x-content-type-options':'nosniff','x-frame-options':'DENY',
    'content-security-policy':"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"});
  new Headers(extra).forEach((value,key)=>headers.set(key,value));return new Response(text,{status,headers});
}
const clearCookie=cookieName+'=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Strict';
const unavailable=()=>response(503,'Reviewer consent is unavailable.');
class ConsentFailure extends Error {constructor(readonly status:number,readonly safeMessage:string){super(safeMessage);}}
function reject(status:number,text='Reviewer consent could not be verified.'):never {throw new ConsentFailure(status,text);}
const encode=(value:string)=>btoa(value).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
function decode(value:string):unknown{
  if(!/^[A-Za-z0-9_-]+$/.test(value))return null;
  try {const bytes=atob(value.replace(/-/g,'+').replace(/_/g,'/'));if(encode(bytes)!==value)return null;
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Uint8Array.from(bytes,char=>char.charCodeAt(0))));}catch {return null;}
}
function ordinarySession(session:VerifiedReviewerConsentSession|null,config:ReviewerConsentConfiguration,now:number){
  if(!session||session.userId!==config.ownerSub||typeof session.accessToken!=='string'||session.accessToken.length>16384)reject(403,'Sign in using the separately approved dedicated reviewer account. Website onboarding is not used by this gate.');
  const segments=session.accessToken.split('.'),claims=segments.length===3?decode(segments[1]!):null;
  if(!object(claims)||claims.iss!==config.issuer||claims.sub!==config.ownerSub||claims.aud!=='authenticated'||claims.role!=='authenticated'||
    claims.client_id!=null||claims.is_anonymous!==false||typeof claims.session_id!=='string'||!uuid.test(claims.session_id)||
    typeof claims.exp!=='number'||!Number.isFinite(claims.exp)||claims.exp*1000<=now||
    typeof claims.iat!=='number'||!Number.isFinite(claims.iat)||claims.iat*1000>now+60000)reject(403);
  return {userId:session.userId,sessionId:claims.session_id,accessToken:session.accessToken};
}
function randomNonce(){const bytes=crypto.getRandomValues(new Uint8Array(32));return encode(String.fromCharCode(...bytes));}
interface Nonce {authorizationId:string;userId:string;sessionId:string;expiresAt:number;approve:string;deny:string}
function readNonce(request:Request,now:number):Nonce|null{
  const matches=(request.headers.get('cookie')??'').split(';').map(part=>part.trim()).filter(part=>part.startsWith(cookieName+'='));
  const match=matches[0];if(matches.length!==1||!match||match.length>2048)return null;
  const value=decode(match.slice(cookieName.length+1));
  if(!object(value)||!keys(value,['authorizationId','userId','sessionId','expiresAt','approve','deny'])||typeof value.authorizationId!=='string'||!authorizationId.test(value.authorizationId)||
    typeof value.userId!=='string'||!uuid.test(value.userId)||typeof value.sessionId!=='string'||!uuid.test(value.sessionId)||typeof value.expiresAt!=='number'||
    value.expiresAt<=now||value.expiresAt>now+nonceAge||typeof value.approve!=='string'||!noncePattern.test(value.approve)||
    typeof value.deny!=='string'||!noncePattern.test(value.deny)||value.approve===value.deny)return null;
  return value as unknown as Nonce;
}
async function boundedText(body:ReadableStream<Uint8Array>|null,maximum:number,signal:AbortSignal,oversizeStatus=502){
  if(!body)reject(400);const reader=body.getReader();let size=0;const chunks:Uint8Array[]=[];
  const abort=()=>{void reader.cancel().catch(()=>{});};signal.addEventListener('abort',abort,{once:true});
  try {for(;;){if(signal.aborted){await reader.cancel();reject(502);}const part=await reader.read();if(part.done)break;
    if(part.value.byteLength===0){await reader.cancel();reject(502);}
    size+=part.value.byteLength;if(size>maximum){await reader.cancel();reject(oversizeStatus);}chunks.push(part.value);}
    if(signal.aborted)reject(502);const bytes=new Uint8Array(size);let position=0;for(const chunk of chunks){bytes.set(chunk,position);position+=chunk.length;}
    return new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  }finally {signal.removeEventListener('abort',abort);reader.releaseLock();}
}
/** Same bounded reader for the fixed Boolean RPC and native consent REST API. */
export async function readReviewerConsentJson(answer:Response,signal:AbortSignal,maximum=maxBody):Promise<unknown>{
  if(answer.status!==200||answer.headers.get('content-type')?.split(';')[0]!=='application/json'){await answer.body?.cancel();reject(502);}
  return JSON.parse(await boundedText(answer.body,maximum,signal)) as unknown;
}
/** Route-owned SDK fetch: check bytes BEFORE the SDK parses user/refresh JSON.
 * Local408 uses a distinct finite error code, not an invented provider status.
 * A sealed client never sends a later SDK refresh retry. The caller's existing
 * Auth budget owns its absolute deadline and aborts the underlying request. */
export function createReviewerConsentAuthFetch(fetcher:typeof fetch,signal:AbortSignal):typeof fetch {
  let sealed=false;
  const failure=(reason:'request_invalid'|'response_invalid'|'aborted'|'unavailable'|'upstream_failure',upstreamStatus?:number)=>{
    sealed=true;return new Response(JSON.stringify({error_code:upstreamStatus===undefined?'reviewer_consent_auth_response_invalid':'reviewer_consent_auth_upstream_failure',
      msg:'Reviewer consent Auth is unavailable.',reason,...(upstreamStatus===undefined?{}:{upstream_status:upstreamStatus})}),
      {status:408,headers:{'content-type':'application/json','x-tsukimi-auth-rejection':'local',
        ...(upstreamStatus===undefined?{}:{'x-tsukimi-auth-upstream-status':String(upstreamStatus)})}});
  };
  return async(input,init)=>{
    if(sealed||signal.aborted)return failure('aborted');
    try {
      if(!(typeof input==='string'||input instanceof URL)||utf8Bytes(String(input))>4096||
        init?.body!=null&&(typeof init.body!=='string'||utf8Bytes(init.body)>8192))return failure('request_invalid');
      let headerBytes=0;new Headers(init?.headers).forEach((value,key)=>{headerBytes+=utf8Bytes(key)+utf8Bytes(value)+4;});
      if(headerBytes>24576)return failure('request_invalid');
      const answer=await fetcher(input,{...init,redirect:'manual'}),headers=new Headers(answer.headers);
      // fetch returns a decoded body; old transport lengths/encodings must not
      // describe the newly constructed UTF-8 response.
      for(const name of ['content-length','content-encoding','transfer-encoding'])headers.delete(name);
      if(signal.aborted){void answer.body?.cancel().catch(()=>{});return failure('aborted');}
      if(answer.status>=300&&answer.status<400&&answer.status!==304){void answer.body?.cancel().catch(()=>{});return failure('response_invalid');}
      if([204,205,304].includes(answer.status))return new Response(null,{status:answer.status,statusText:answer.statusText,headers});
      const declared=answer.headers.get('content-length');
      if(answer.status<200||answer.status>599||answer.headers.get('content-type')?.split(';')[0]!=='application/json'||
        declared!==null&&(!/^[0-9]{1,10}$/.test(declared)||Number(declared)>maxBody)){
        void answer.body?.cancel().catch(()=>{});return failure('response_invalid');
      }
      const text=await boundedText(answer.body,maxBody,signal);JSON.parse(text);
      if(signal.aborted)return failure('aborted');
      // The installed SDK retries these statuses. Keep the observed provider
      // status explicit while returning a marked LOCAL terminal error, so an
      // unknown refresh outcome cannot cause another credential POST.
      if([502,503,504].includes(answer.status))return failure('upstream_failure',answer.status);
      if(!answer.ok)sealed=true;
      return new Response(text,{status:answer.status,statusText:answer.statusText,headers});
    }catch {return failure(signal.aborted?'aborted':'unavailable');}
  };
}
function binding(value:unknown,id:string,config:ReviewerConsentConfiguration){
  if(object(value)&&Object.hasOwn(value,'redirect_url')&&!Object.hasOwn(value,'authorization_id'))reject(409,
    'An existing grant was automatically processed without a verifiable client binding. Reconnect only through the separately approved fresh-consent setup; this route will not infer a client or follow that redirect.');
  if(!object(value)||value.authorization_id!==id||!object(value.client)||!object(value.user)||value.user.id!==config.ownerSub||typeof value.scope!=='string'||value.scope.length>1024)reject(403);
  const clientId=value.client.id,client=config.clients.find(item=>item.id===clientId);
  if(!client||value.redirect_uri!==client.callback)reject(403);
  const scopes=value.scope===''?[]:value.scope.split(' ');
  if(scopes.some(scope=>!scope)||new Set(scopes).size!==scopes.length||scopes.length!==client.scopes.length||scopes.some(scope=>!client.scopes.includes(scope)))reject(403);
  return {client,name:typeof value.client.name==='string'&&value.client.name.length<=256?value.client.name:'Configured reviewer connection'};
}
function checkedRedirect(value:unknown,client:ReviewerConsentClient,decision:'approve'|'deny'){
  if(!object(value)||!keys(value,['redirect_url']))reject(502);
  const url=safeUrl(value.redirect_url),base=new URL(client.callback);
  if(!url||url.origin!==base.origin||url.pathname!==base.pathname)reject(502);
  const additions=decision==='approve'?['code','state']:['error','error_description','state'];
  for(const [key,item] of base.searchParams)if(url.searchParams.getAll(key).length!==1||url.searchParams.get(key)!==item)reject(502);
  for(const key of url.searchParams.keys())if(!base.searchParams.has(key)&&!additions.includes(key))reject(502);
  for(const key of additions)if(url.searchParams.getAll(key).length>1)reject(502);
  if(decision==='approve'?!url.searchParams.get('code'):url.searchParams.get('error')!=='access_denied')reject(502);
  return url.href;
}

/** Trusted server composition only: configuration and adapters are not request fields. */
export function createReviewerConsentHandler(input:unknown,dependencies:ReviewerConsentDependencies){
  const config=configuration(input),clock=dependencies.now??Date.now,fetcher=dependencies.fetch??fetch;
  return async(request:Request):Promise<Response>=>{
    if(!config||typeof dependencies.authorizeBinding!=='function'||request.method==='POST'&&typeof dependencies.reserveDecision!=='function')return unavailable();
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),8000);
    const abort=()=>controller.abort();request.signal.addEventListener('abort',abort,{once:true});if(request.signal.aborted)abort();
    let consumeNonce=false;
    try {
      const url=new URL(request.url);if(url.origin!==config.origin||url.pathname!==path)reject(400);
      if(!['GET','POST'].includes(request.method))return response(405,'Method unavailable.',{allow:'GET, POST'});
      let id:string,decision:'approve'|'deny'|undefined,nonce:Nonce|null=null;
      if(request.method==='GET'){
        if([...url.searchParams.keys()].some(key=>key!=='authorization_id')||url.searchParams.getAll('authorization_id').length!==1)reject(400);
        id=url.searchParams.get('authorization_id')!;
      }else {
        if(request.headers.get('origin')!==config.origin||request.headers.has('sec-fetch-site')&&request.headers.get('sec-fetch-site')!=='same-origin')reject(403);
        if(url.search||request.headers.get('content-type')?.split(';')[0]!=='application/x-www-form-urlencoded')reject(400);
        nonce=readNonce(request,clock());if(!nonce)reject(403);
        const text=await boundedText(request.body,4096,controller.signal,413),fields=new URLSearchParams(text);
        if([...fields.keys()].length!==3||!['authorization_id','decision','nonce'].every(key=>fields.getAll(key).length===1))reject(400);
        id=fields.get('authorization_id')!;const action=fields.get('decision');if(action!=='approve'&&action!=='deny')reject(400);decision=action;
        if(id!==nonce.authorizationId||fields.get('nonce')!==nonce[decision])reject(403);
      }
      if(!authorizationId.test(id))reject(400);
      const session=ordinarySession(await dependencies.loadSession(controller.signal),config,clock());
      if(nonce&&(nonce.userId!==session.userId||nonce.sessionId!==session.sessionId))reject(403);
      const proof={authorizationId:id,session,clients:config.clients};
      if(decision&&nonce){
        // Reserve the whole nonce generation, including opposing decisions,
        // before either provider endpoint can produce a side effect. The trusted
        // primitive commits a bounded durable record; an unknown RPC/provider
        // outcome never releases it. Cookie removal alone is not replay defense.
        consumeNonce=true;
        const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(nonce.approve+'.'+nonce.deny));
        const nonceSha256=Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join('');
        if(await dependencies.reserveDecision!({...proof,nonceSha256},controller.signal)!==true)reject(503,'Reviewer consent decision is already reserved or unavailable.');
      }else if(await dependencies.authorizeBinding(proof,controller.signal)!==true)reject(503,'Reviewer consent binding is unavailable or unapproved.');
      const call=async(endpoint:string,action?:'approve'|'deny')=>{
        if(controller.signal.aborted)reject(502);
        const answer=await fetcher(config.issuer+'/oauth/authorizations/'+encodeURIComponent(id)+endpoint,{method:action?'POST':'GET',redirect:'manual',
          headers:{authorization:'Bearer '+session.accessToken,apikey:config.apiKey,origin:config.origin,...(action?{'content-type':'application/json'}:{})},
          ...(action?{body:JSON.stringify({action})}:{}),signal:controller.signal});
        return readReviewerConsentJson(answer,controller.signal);
      };
      const details=binding(await call(''),id,config);
      if(!decision){
        const value:Nonce={authorizationId:id,userId:session.userId,sessionId:session.sessionId,expiresAt:clock()+nonceAge,approve:randomNonce(),deny:randomNonce()};
        const html=renderReviewerOAuthConsent({authorizationId:id,mode:details.client.mode,
          clientName:details.name,callback:details.client.callback,scopes:details.client.scopes,approveNonce:value.approve,denyNonce:value.deny});
        return response(200,html,{'set-cookie':cookieName+'='+encode(JSON.stringify(value))+'; Path=/; Max-Age=300; Secure; HttpOnly; SameSite=Strict'},true);
      }
      consumeNonce=true;
      const redirect=checkedRedirect(await call('/consent',decision),details.client,decision);
      return response(303,'',{'location':redirect,'set-cookie':clearCookie});
    }catch(error){
      const failure=error instanceof ConsentFailure?error:new ConsentFailure(502,'Reviewer consent has an unknown or unavailable upstream result. Do not retry this decision automatically.');
      return response(failure.status,failure.safeMessage,consumeNonce?{'set-cookie':clearCookie}:{});
    }finally {clearTimeout(timer);request.signal.removeEventListener('abort',abort);}
  };
}
