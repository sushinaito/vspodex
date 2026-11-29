import {constants,createPublicKey,verify,type JsonWebKey,type KeyObject} from 'node:crypto';

export type McpOAuthTokenRole='review_mcp_batch_auth'|'review_mcp_scheduled_auth';
export interface McpOAuthConfig {
  issuer:string;jwksUrl:string;resource:string;clientId:string;ownerSub:string;requiredScopes:readonly string[];expectedTokenRole:McpOAuthTokenRole;
}
export interface McpOAuthPrincipal {subject:string;clientId:string;audience:string;}
export interface McpOAuthSession extends McpOAuthPrincipal {sessionId:string;issuedAt:number;expiresAt:number;}
export class McpOAuthError extends Error {
  constructor(readonly code:'configuration_invalid'|'unauthorized'='unauthorized'){
    super(code==='configuration_invalid'?'Invalid reviewer OAuth configuration':'Reviewer OAuth authentication rejected');this.name='McpOAuthError';
  }
}
type Algorithm='ES256'|'RS256';
interface PublicSigningKey {algorithm:Algorithm;key:KeyObject;}
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KID=/^[A-Za-z0-9_-]{1,128}$/;
const SCOPE=/^[A-Za-z0-9:._/-]{1,64}$/;
const MAX_JWKS_BYTES=65536,KEY_CACHE_MS=86400000,MIN_REFRESH_MS=300000,MAX_REFRESHES_PER_DAY=4;
function fail(code:'configuration_invalid'|'unauthorized'='unauthorized'):never{throw new McpOAuthError(code);}
function object(value:unknown):value is Record<string,unknown>{
  return value!==null&&typeof value==='object'&&!Array.isArray(value)&&Object.getPrototypeOf(value)===Object.prototype;
}
function httpsIdentifier(value:unknown):value is string{
  if(typeof value!=='string'||value.length>2048)return false;
  try{const url=new URL(value);return url.protocol==='https:'&&!!url.hostname&&!url.username&&!url.password&&!url.port&&!url.search&&!url.hash&&url.href===value;}
  catch{return false;}
}
function bytes(value:string,maximum:number):Buffer{
  if(!/^[A-Za-z0-9_-]+$/.test(value)||value.length>Math.ceil(maximum*4/3))fail();
  const decoded=Buffer.from(value,'base64url');if(decoded.length>maximum||decoded.toString('base64url')!==value)fail();return decoded;
}
function jsonObject(value:Buffer):Record<string,unknown>{
  const parsed:unknown=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(value));if(!object(parsed))fail();return parsed;
}
function publicKeys(value:unknown):Map<string,PublicSigningKey>{
  if(!object(value)||Object.keys(value).some(key=>key!=='keys')||!Array.isArray(value.keys)||value.keys.length<1||value.keys.length>8)fail();
  const result=new Map<string,PublicSigningKey>();
  for(const entry of value.keys){
    if(!object(entry)||typeof entry.kid!=='string'||!KID.test(entry.kid)||result.has(entry.kid)||
      (entry.use!==undefined&&entry.use!=='sig')||(entry.key_ops!==undefined&&(!Array.isArray(entry.key_ops)||entry.key_ops.length!==1||entry.key_ops[0]!=='verify')))fail();
    const shared=['kid','kty','alg','use','key_ops'];let algorithm:Algorithm;
    if(entry.kty==='EC'){
      if(Object.keys(entry).some(key=>![...shared,'crv','x','y'].includes(key))||entry.crv!=='P-256'||typeof entry.x!=='string'||typeof entry.y!=='string'||
        bytes(entry.x,32).length!==32||bytes(entry.y,32).length!==32)fail();algorithm='ES256';
    }else if(entry.kty==='RSA'){
      if(Object.keys(entry).some(key=>![...shared,'n','e'].includes(key))||typeof entry.n!=='string'||entry.e!=='AQAB'||bytes(entry.n,512).length<256)fail();algorithm='RS256';
    }else fail();
    if(entry.alg!==undefined&&entry.alg!==algorithm)fail();
    const key=createPublicKey({key:entry as JsonWebKey,format:'jwk'}),details=key.asymmetricKeyDetails;
    if(algorithm==='ES256'&&(key.asymmetricKeyType!=='ec'||details?.namedCurve!=='prime256v1')||algorithm==='RS256'&&
      (key.asymmetricKeyType!=='rsa'||!details?.modulusLength||details.modulusLength<2048||details.modulusLength>4096||details.publicExponent!==65537n))fail();
    result.set(entry.kid,{algorithm,key});
  }
  return result;
}

/** Explicit and import-inert. This authenticates private MCP principals only;
 * it does not establish live issuer issuance, revocation or Data API isolation.
 * Injection is for owned fixtures, never populated from caller token fields.
 */
export function createMcpOAuthVerifier(configuration:McpOAuthConfig,options:{fetch?:typeof fetch;now?:()=>number}={}){
  if(!object(configuration)||Object.keys(configuration).some(key=>!['issuer','jwksUrl','resource','clientId','ownerSub','requiredScopes','expectedTokenRole'].includes(key))||
    !httpsIdentifier(configuration.issuer)||new URL(configuration.issuer).pathname!=='/auth/v1'||
    configuration.jwksUrl!==configuration.issuer+'/.well-known/jwks.json'||!httpsIdentifier(configuration.resource)||
    typeof configuration.clientId!=='string'||!UUID.test(configuration.clientId)||typeof configuration.ownerSub!=='string'||!UUID.test(configuration.ownerSub)||
    typeof configuration.expectedTokenRole!=='string'||!['review_mcp_batch_auth','review_mcp_scheduled_auth'].includes(configuration.expectedTokenRole)||
    !Array.isArray(configuration.requiredScopes)||configuration.requiredScopes.length>8||configuration.requiredScopes.some(scope=>typeof scope!=='string'||!SCOPE.test(scope))||
    new Set(configuration.requiredScopes).size!==configuration.requiredScopes.length||!object(options)||Object.keys(options).some(key=>!['fetch','now'].includes(key))||
    options.fetch!==undefined&&typeof options.fetch!=='function'||options.now!==undefined&&typeof options.now!=='function')fail('configuration_invalid');
  const config=Object.freeze({...configuration,requiredScopes:Object.freeze([...configuration.requiredScopes])});
  const request=options.fetch??globalThis.fetch,now=options.now??Date.now;
  const protectedMetadata=Object.freeze({resource:config.resource,authorization_servers:Object.freeze([config.issuer]),
    scopes_supported:Object.freeze([...new Set(['openid',...config.requiredScopes])])});
  let cached:Map<string,PublicSigningKey>|undefined,expiresAt=0,pending:Promise<void>|undefined,lastAttempt=-Infinity,day=-1,attempts=0;
  const clock=()=>{const value=now();if(!Number.isSafeInteger(value)||value<=0)fail();return value;};
  async function refresh(time:number):Promise<void>{
    if(pending)return await pending;
    const currentDay=Math.floor(time/86400000);if(currentDay>day){day=currentDay;attempts=0;}
    if(currentDay<day||attempts>=MAX_REFRESHES_PER_DAY||time-lastAttempt<MIN_REFRESH_MS)fail();
    attempts++;lastAttempt=time;
    pending=(async()=>{
      const controller=new AbortController();let reader:ReadableStreamDefaultReader<Uint8Array>|undefined;
      const cancel=()=>{controller.abort();if(reader)void reader.cancel().catch(()=>{});};
      let timer:ReturnType<typeof setTimeout>|undefined;
      const timeout=new Promise<never>((_resolve,reject)=>{timer=setTimeout(()=>{cancel();reject(new McpOAuthError());},8000);});
      try{
        const work=(async()=>{
          const response=await request(config.jwksUrl,{method:'GET',redirect:'error',credentials:'omit',headers:{accept:'application/json, application/jwk-set+json'},signal:controller.signal});
          const contentType=response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
          const length=response.headers.get('content-length');
          if(response.status!==200||!['application/json','application/jwk-set+json'].includes(contentType??'')||!response.body||
            length!==null&&(!/^[0-9]{1,6}$/.test(length)||Number(length)>MAX_JWKS_BYTES)){
            if(response.body)void response.body.cancel().catch(()=>{});fail();
          }
          reader=response.body.getReader();const chunks:Uint8Array[]=[];let total=0;
          for(;;){const next=await reader.read();if(next.done)break;if(!(next.value instanceof Uint8Array)||next.value.byteLength===0)fail();total+=next.value.byteLength;
            if(total>MAX_JWKS_BYTES)fail();chunks.push(next.value);}
          const result=publicKeys(jsonObject(Buffer.concat(chunks)));
          if(controller.signal.aborted)fail();cached=result;expiresAt=clock()+KEY_CACHE_MS;
        })();
        await Promise.race([work,timeout]);
      }catch{cancel();fail();}finally{if(timer!==undefined)clearTimeout(timer);try{reader?.releaseLock();}catch{/* Cancellation can leave a pending read. */}}
    })();
    try{await pending;}finally{pending=undefined;}
  }
  async function signingKey(kid:string):Promise<PublicSigningKey>{
    const time=clock();if(cached&&time<expiresAt&&cached.has(kid))return cached.get(kid)!;
    await refresh(time);if(!cached||clock()>=expiresAt||!cached.has(kid))fail();return cached.get(kid)!;
  }
    async function verifyBearerSession(header:string|undefined):Promise<McpOAuthSession>{
      try{
        if(typeof header!=='string'||header.length>8199||!/^Bearer [A-Za-z0-9_.-]+$/i.test(header))fail();
        const token=header.slice(7);if(token.length>8192)fail();const parts=token.split('.');if(parts.length!==3)fail();
        const protectedHeader=jsonObject(bytes(parts[0]!,1024)),claims=jsonObject(bytes(parts[1]!,6144));
        if(Object.keys(protectedHeader).some(key=>!['alg','kid','typ'].includes(key))||typeof protectedHeader.alg!=='string'||!['ES256','RS256'].includes(protectedHeader.alg)||
          typeof protectedHeader.kid!=='string'||!KID.test(protectedHeader.kid)||protectedHeader.typ!==undefined&&(typeof protectedHeader.typ!=='string'||!['JWT','at+jwt'].includes(protectedHeader.typ)))fail();
        const algorithm=protectedHeader.alg as Algorithm,signature=bytes(parts[2]!,512);
        if(algorithm==='ES256'&&signature.length!==64||algorithm==='RS256'&&signature.length<256)fail();
        const time=clock(),seconds=time/1000;
        if(claims.iss!==config.issuer||claims.aud!==config.resource||claims.client_id!==config.clientId||claims.sub!==config.ownerSub||
          !Number.isSafeInteger(claims.iat)||!Number.isSafeInteger(claims.exp)||(claims.iat as number)<=0||(claims.iat as number)>seconds+30||
          (claims.exp as number)<=seconds||(claims.exp as number)<=(claims.iat as number)||(claims.exp as number)-(claims.iat as number)>3600||
          claims.nbf!==undefined&&(!Number.isSafeInteger(claims.nbf)||(claims.nbf as number)>seconds)||
          claims.role!==config.expectedTokenRole||claims.is_anonymous!==false||typeof claims.aal!=='string'||!['aal1','aal2'].includes(claims.aal)||
          typeof claims.session_id!=='string'||!UUID.test(claims.session_id)||typeof claims.email!=='string'||claims.email.length>320||typeof claims.phone!=='string'||claims.phone.length>32)fail();
        let granted:string[]=[];
        if(claims.scope!==undefined){if(typeof claims.scope!=='string'||claims.scope.length>1024)fail();granted=claims.scope.split(' ');
          if(granted.length>16||granted.some(scope=>!SCOPE.test(scope))||new Set(granted).size!==granted.length)fail();}
        if(config.requiredScopes.some(scope=>!granted.includes(scope)))fail();
        const key=await signingKey(protectedHeader.kid);if(key.algorithm!==algorithm)fail();
        if(!verify('sha256',Buffer.from(`${parts[0]}.${parts[1]}`),algorithm==='ES256'?{key:key.key,dsaEncoding:'ieee-p1363'}:
          {key:key.key,padding:constants.RSA_PKCS1_PADDING},signature))fail();
        // Key retrieval can consume the remaining lifetime; never authenticate
        // a token that expired while awaiting the trusted issuer response.
        const verifiedSeconds=clock()/1000;
        if((claims.exp as number)<=verifiedSeconds||(claims.iat as number)>verifiedSeconds+30||
          claims.nbf!==undefined&&(claims.nbf as number)>verifiedSeconds)fail();
        return Object.freeze({subject:config.ownerSub,clientId:config.clientId,audience:config.resource,
          sessionId:claims.session_id,issuedAt:claims.iat as number,expiresAt:claims.exp as number});
      }catch{fail();}
    }
  return Object.freeze({requiredScopes:config.requiredScopes,protectedMetadata,verifyBearerSession,
    async verifyBearer(header:string|undefined):Promise<McpOAuthPrincipal>{
      const session=await verifyBearerSession(header);
      return Object.freeze({subject:session.subject,clientId:session.clientId,audience:session.audience});
    },
  });
}
