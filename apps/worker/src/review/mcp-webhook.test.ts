import {createHmac} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import type {IncomingMessage,ServerResponse} from 'node:http';
import {createServer} from 'node:https';
import type {RequestOptions} from 'node:https';
import type {Socket} from 'node:net';
import type {Duplex} from 'node:stream';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterAll,afterEach,beforeAll,beforeEach,describe,expect,it,vi} from 'vitest';

// Failure/quota plan was written before this file. DNS/HTTPS interception exists
// only in this test: validated public addresses are recorded, then a trusted
// wrapper connects to our disposable loopback TLS server using its owned CA.
// There is no production resolver, CA, proxy or transport override.
const seams=vi.hoisted(()=>({resolve:vi.fn(),request:vi.fn()}));
vi.mock('node:dns/promises',()=>({lookup:seams.resolve}));
vi.mock('node:https',async importOriginal=>({
  ...await importOriginal<typeof import('node:https')>(),request:seams.request,
}));
import {sendReviewWebhook,verifyReviewCallback} from './mcp-webhook';

const secret='whsec_'+Buffer.alloc(32,47).toString('base64');
const subscription='subscription_fixture_1';
const hostname='review-webhook.fixture.invalid';
const callback=`https://${hostname}:9443/private-callback?opaque=fixture`;
const event={eventId:'pickup_20261005_0730',name:'review.pickup_slot',
  timestamp:'2026-10-05T07:30:00.000Z',data:{slot:'20261005T0730Z'},cursor:null} as const;
const posts:Array<{body:Buffer,headers:IncomingMessage['headers'],sni:string|undefined}>=[];
const pins:Array<{address:string,family:number}>=[];
const optionsSeen:RequestOptions[]=[];
const sockets=new Set<Duplex>();
let directory:string,ca:Buffer,port:number;
let handler:(req:IncomingMessage,res:ServerResponse,body:Buffer)=>void;
let nativeRequest:typeof import('node:https')['request'];
const server=createServer();

beforeAll(async()=>{
  directory=mkdtempSync(join(tmpdir(),'review-webhook-tls-'));
  const key=join(directory,'key.pem'),certificate=join(directory,'certificate.pem');
  writeFileSync(join(directory,'openssl.cnf'),`[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=${hostname}\n[ext]\nsubjectAltName=DNS:${hostname}\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,digitalSignature,keyEncipherment\n`);
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,
    '-out',certificate,'-config',join(directory,'openssl.cnf'),'-days','1'],{stdio:'ignore',timeout:5000});
  ca=readFileSync(certificate);server.setSecureContext({key:readFileSync(key),cert:ca});
  nativeRequest=(await vi.importActual<typeof import('node:https')>('node:https')).request;
  server.on('connection',socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));});
  server.on('tlsClientError',()=>{});
  server.on('request',async(req,res)=>{
    const chunks:Buffer[]=[];for await(const part of req)chunks.push(Buffer.from(part));
    const body=Buffer.concat(chunks);
    posts.push({body,headers:req.headers,sni:(req.socket as Socket&{servername?:string}).servername});
    handler(req,res,body);
  });
  await new Promise<void>((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('Owned TLS fixture startup deadline')),2000);
    server.once('error',reject);server.listen(0,'127.0.0.1',()=>{clearTimeout(timer);resolve();});
  });
  port=(server.address() as {port:number}).port;
});
beforeEach(()=>{
  posts.length=0;pins.length=0;optionsSeen.length=0;
  seams.resolve.mockReset().mockResolvedValue([{address:'93.184.216.34',family:4}]);
  seams.request.mockReset().mockImplementation((options:RequestOptions,reply:(res:IncomingMessage)=>void)=>{
    optionsSeen.push(options);
    (options.lookup as Function)(hostname,{family:0,all:false},(error:Error|null,address:string,family:number)=>{
      expect(error).toBeNull();pins.push({address,family});
    });
    return nativeRequest({...options,port,ca,
      lookup:(_host,_options,done)=>done(null,'127.0.0.1',4)},reply);
  });
  handler=(_req,res)=>{res.writeHead(204);res.end();};
});
afterEach(()=>{for(const socket of sockets)socket.destroy();vi.restoreAllMocks();});
afterAll(async()=>{for(const socket of sockets)socket.destroy();
  await new Promise<void>(resolve=>server.close(()=>resolve()));rmSync(directory,{recursive:true,force:true});});

describe('inactive bounded MCP signed webhook transport',()=>{
  it('signs once and delivers exact UTF8 bytes with pinned DNS, original Host/SNI and verified TLS',async()=>{
    const value={...event,data:{label:'日本語 😉',slot:'20261005T0730Z'}};
    const receipt=await sendReviewWebhook(callback,secret,subscription,value);
    expect(receipt).toEqual({status:'accepted',attempted:true,body_bytes:Buffer.byteLength(JSON.stringify(value)),response_bytes:0,http_status:204,retry:false});
    expect(posts).toHaveLength(1);expect(seams.resolve).toHaveBeenCalledTimes(1);
    expect(seams.resolve).toHaveBeenCalledWith(hostname,{all:true,verbatim:true});
    expect(pins).toEqual([{address:'93.184.216.34',family:4}]);
    const post=posts[0]!;expect(post.body.toString()).toBe(JSON.stringify(value));
    expect(post.headers.host).toBe(`${hostname}:9443`);expect(post.sni).toBe(hostname);
    expect(post.headers['x-mcp-subscription-id']).toBe(subscription);
    expect(post.headers['webhook-id']).toBe(value.eventId);
    const signedAt=String(post.headers['webhook-timestamp']);expect(Math.abs(Number(signedAt)-Date.now()/1000)).toBeLessThan(2);
    const expected=createHmac('sha256',Buffer.from(secret.slice(6),'base64')).update(`${value.eventId}.${signedAt}.`).update(post.body).digest('base64');
    expect(post.headers['webhook-signature']).toBe(`v1,${expected}`);
    expect(optionsSeen[0]).toMatchObject({hostname,servername:hostname,method:'POST',agent:false,rejectUnauthorized:true,autoSelectFamily:false});
    expect(optionsSeen[0]).not.toHaveProperty('ca');expect(optionsSeen[0]).not.toHaveProperty('checkServerIdentity');
  });
  it('verifies a fresh single-use signed challenge and refuses a previous echo',async()=>{
    const challenges:string[]=[];const ids:string[]=[];
    handler=(req,res,body)=>{const parsed=JSON.parse(body.toString());
      expect(Object.keys(parsed).sort()).toEqual(['challenge','type']);expect(parsed.type).toBe('verification');
      challenges.push(parsed.challenge);ids.push(String(req.headers['webhook-id']));
      const signedAt=String(req.headers['webhook-timestamp']);
      const signature=createHmac('sha256',Buffer.from(secret.slice(6),'base64')).update(`${req.headers['webhook-id']}.${signedAt}.`).update(body).digest('base64');
      expect(req.headers['webhook-signature']).toBe(`v1,${signature}`);
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({challenge:challenges.length===3?challenges[0]:parsed.challenge}));};
    expect((await verifyReviewCallback(callback,secret,subscription)).status).toBe('verified');
    expect((await verifyReviewCallback(callback,secret,subscription)).status).toBe('verified');
    expect(await verifyReviewCallback(callback,secret,subscription)).toMatchObject({status:'failed',reason:'challenge_failed',attempted:true,retry:false});
    expect(new Set(challenges).size).toBe(3);expect(new Set(ids).size).toBe(3);expect(posts).toHaveLength(3);
  });
  it.each(['http://public.example/path','https://user:password@public.example/path',
    'https://public.example/path#fragment','file:///etc/passwd','not a URL',
    'https://127.0.0.1/callback','https://[::1]/callback'])('rejects unsafe callback %s before a connection',async url=>{
    const receipt=await sendReviewWebhook(url,secret,subscription,event);
    expect(receipt.status).toBe('failed');expect(receipt.attempted).toBe(false);
    expect(seams.request).not.toHaveBeenCalled();
    expect(JSON.stringify(receipt)).not.toContain(url);
  });
  it.each(['whsec_'+Buffer.alloc(23).toString('base64'),'whsec_'+Buffer.alloc(65).toString('base64'),
    secret+'\n',secret.replace(/=$/,''),secret.replace('whsec_',''), 'whsec_!!!!'])('rejects invalid canonical signing key #%#',async key=>{
    expect(await sendReviewWebhook(callback,key,subscription,event)).toMatchObject({status:'failed',reason:'invalid_input',attempted:false});
    expect(seams.resolve).not.toHaveBeenCalled();expect(seams.request).not.toHaveBeenCalled();
  });
  it('rejects unsafe identifiers, malformed events and non-JSON data before DNS',async()=>{
    const circular:Record<string,unknown>={};circular.self=circular;
    for(const bad of [{...event,eventId:'bad\r\nid'}, {...event,name:'non-ascii-名'},
      {...event,timestamp:'2026-10-05'}, {...event,cursor:'cursor'}, {...event,data:[]},
      {...event,data:{circular}}, {...event,data:{unsupported:1n}}, {...event,extra:true}]){
      expect(await sendReviewWebhook(callback,secret,subscription,bad as never)).toMatchObject({status:'failed',reason:'invalid_input',attempted:false});
    }
    expect(await sendReviewWebhook(callback,secret,'unsafe\nsubscription',event)).toMatchObject({status:'failed',reason:'invalid_input',attempted:false});
    expect(seams.resolve).not.toHaveBeenCalled();
  });
  it('accepts a complete 1024-byte body and rejects byte1025 before DNS',async()=>{
    const initial={...event,data:{text:''}},overhead=Buffer.byteLength(JSON.stringify(initial));
    const maximum={...event,data:{text:'x'.repeat(1024-overhead)}};
    expect((await sendReviewWebhook(callback,secret,subscription,maximum)).status).toBe('accepted');
    expect(posts[0]!.body.length).toBe(1024);seams.resolve.mockClear();seams.request.mockClear();
    expect(await sendReviewWebhook(callback,secret,subscription,{...maximum,data:{text:maximum.data.text+'x'}})).toMatchObject({status:'failed',reason:'invalid_input',attempted:false});
    expect(seams.resolve).not.toHaveBeenCalled();expect(seams.request).not.toHaveBeenCalled();
  });
  it.each(['0.1.2.3','10.0.0.1','100.64.0.1','100.127.255.255','127.1.2.3','169.254.1.1',
    '172.16.0.1','172.31.255.254','192.0.0.9','192.0.2.1','192.88.99.1','192.168.1.1',
    '198.18.0.1','198.19.255.255','198.51.100.1','203.0.113.1','224.0.0.1','239.1.1.1','240.0.0.1','255.255.255.255',
    '::','::1','::ffff:93.184.216.34','::ffff:127.0.0.1','64:ff9b::5db8:d822',
    '64:ff9b:1::5db8:d822','100::1','2001::1','2001:2::1','2001:10::1','2001:20::1',
    '2001:db8::1','2002:5db8:d822::1','3ffe::1','3fff::1','fc00::1','fdff::1','fe80::1','ff02::1','2606:4700::1%eth0'])('refuses nonpublic destination %s',async address=>{
    seams.resolve.mockResolvedValue([{address,family:address.includes(':')?6:4}]);
    expect(await sendReviewWebhook(callback,secret,subscription,event)).toMatchObject({status:'failed',reason:'unsafe_destination',attempted:false});
    expect(seams.request).not.toHaveBeenCalled();
  });
  it('accepts a validated public IPv6 address and keeps its pin without claiming fixture IPv6 routing',async()=>{
    seams.resolve.mockResolvedValue([{address:'2606:4700:4700::1111',family:6}]);
    expect((await sendReviewWebhook(callback,secret,subscription,event)).status).toBe('accepted');
    expect(pins).toEqual([{address:'2606:4700:4700::1111',family:6}]);
  });
  it('refuses every mixed, invalid-family, empty or excessive DNS answer',async()=>{
    for(const answers of [[],[{address:'93.184.216.34',family:4},{address:'127.0.0.1',family:4}],
      [{address:'93.184.216.34',family:6}],Array.from({length:17},()=>({address:'93.184.216.34',family:4}))]){
      seams.resolve.mockResolvedValue(answers);
      expect(await sendReviewWebhook(callback,secret,subscription,event)).toMatchObject({status:'failed',reason:'unsafe_destination',attempted:false});
    }expect(seams.request).not.toHaveBeenCalled();
  });
  it('pins the first answer, independently revalidates the next connection and blocks rebinding',async()=>{
    seams.resolve.mockResolvedValueOnce([{address:'93.184.216.34',family:4}]).mockResolvedValueOnce([{address:'127.0.0.1',family:4}]);
    expect((await sendReviewWebhook(callback,secret,subscription,event)).status).toBe('accepted');
    expect(await sendReviewWebhook(callback,secret,subscription,event)).toMatchObject({status:'failed',reason:'unsafe_destination',attempted:false});
    expect(posts).toHaveLength(1);expect(seams.resolve).toHaveBeenCalledTimes(2);expect(seams.request).toHaveBeenCalledTimes(1);
  });
  it('categorizes DNS failure without exposing its raw secret or callback',async()=>{
    seams.resolve.mockRejectedValue(new Error(`${callback} ${secret}`));
    const receipt=await sendReviewWebhook(callback,secret,subscription,event);
    expect(receipt).toMatchObject({status:'failed',reason:'dns_failed',attempted:false,retry:false});
    expect(JSON.stringify(receipt)).not.toContain(secret);expect(JSON.stringify(receipt)).not.toContain(callback);
  });
  it.each([301,302,307,308])('never follows redirect %i or repeats delivery',async code=>{
    handler=(_req,res)=>{res.writeHead(code,{location:'https://127.0.0.1/never'});res.end();};
    expect(await sendReviewWebhook(callback,secret,subscription,event)).toMatchObject({status:'failed',reason:'redirect',http_status:code,attempted:true,retry:false});
    expect(posts).toHaveLength(1);expect(seams.request).toHaveBeenCalledTimes(1);
  });
  it.each([400,401,410,413,500])('returns finite failure for HTTP%i without retry/raw response',async code=>{
    handler=(_req,res)=>{res.writeHead(code);res.end(`${secret} ${callback}`);};
    const receipt=await sendReviewWebhook(callback,secret,subscription,event);
    expect(receipt).toMatchObject({status:'failed',reason:'http_rejected',http_status:code,retry:false});
    expect(JSON.stringify(receipt)).not.toContain(secret);expect(JSON.stringify(receipt)).not.toContain(callback);expect(posts).toHaveLength(1);
  });
  it.each(['declared','streamed'])('aborts %s responses beyond4096 bytes',async kind=>{
    handler=(_req,res)=>{res.writeHead(200,kind==='declared'?{'content-length':'5000'}:{});res.end('x'.repeat(5000));};
    expect(await sendReviewWebhook(callback,secret,subscription,event)).toMatchObject({status:'failed',reason:'response_limit',attempted:true,retry:false});
    expect(posts).toHaveLength(1);
  });
  it('accepts exactly4096 response bytes',async()=>{
    handler=(_req,res)=>{res.writeHead(200);res.end('x'.repeat(4096));};
    expect(await sendReviewWebhook(callback,secret,subscription,event)).toMatchObject({status:'accepted',response_bytes:4096,retry:false});
  });
  it.each(['dns','headers','body'])('bounds stalled %s under one total deadline without retry',async stage=>{
    if(stage==='dns')seams.resolve.mockImplementation(()=>new Promise(()=>{}));
    else handler=(_req,res)=>{if(stage==='body'){res.writeHead(200);res.write('partial');}};
    const started=performance.now(),receipt=await sendReviewWebhook(callback,secret,subscription,event,{timeoutMs:40});
    expect(receipt).toMatchObject({status:'failed',reason:'timeout',attempted:stage!=='dns',retry:false});
    expect(performance.now()-started).toBeLessThan(500);expect(seams.request.mock.calls.length).toBe(stage==='dns'?0:1);
  });
  it('does not start a connection when DNS resolves after expiry',async()=>{
    seams.resolve.mockImplementation(()=>new Promise(resolve=>setTimeout(()=>resolve([{address:'93.184.216.34',family:4}]),80)));
    expect(await sendReviewWebhook(callback,secret,subscription,event,{timeoutMs:20})).toMatchObject({status:'failed',reason:'timeout',attempted:false});
    await new Promise(resolve=>setTimeout(resolve,100));expect(seams.request).not.toHaveBeenCalled();
  });
  it.each([0,-1,10001,Infinity,1.5])('refuses invalid timeout %s before DNS',async timeoutMs=>{
    expect(await sendReviewWebhook(callback,secret,subscription,event,{timeoutMs})).toMatchObject({status:'failed',reason:'invalid_input',attempted:false});
    expect(seams.resolve).not.toHaveBeenCalled();
  });
  it.each(['untrusted_ca','wrong_hostname'])('retains native TLS rejection for %s',async kind=>{
    seams.request.mockImplementation((options:RequestOptions,reply:(res:IncomingMessage)=>void)=>{
      optionsSeen.push(options);return nativeRequest({...options,port,
        ...(kind==='wrong_hostname'?{ca,servername:'other.fixture.invalid'}:{}),
        lookup:(_host,_opts,done)=>done(null,'127.0.0.1',4)},reply);});
    expect(await sendReviewWebhook(callback,secret,subscription,event)).toMatchObject({status:'failed',reason:'transport_failed',attempted:true,retry:false});
    expect(optionsSeen[0]!.rejectUnauthorized).toBe(true);expect(posts).toHaveLength(0);
  });
  it.each(['wrong','malformed','additional','not_json'])('rejects %s challenge echoes',async kind=>{
    handler=(_req,res,body)=>{const {challenge}=JSON.parse(body.toString());res.writeHead(200);
      res.end(kind==='wrong'?JSON.stringify({challenge:'x'.repeat(challenge.length)}):kind==='malformed'?JSON.stringify({challenge:1}):kind==='additional'?JSON.stringify({challenge,extra:true}):'not-json');};
    expect(await verifyReviewCallback(callback,secret,subscription)).toMatchObject({status:'failed',reason:'challenge_failed',attempted:true,retry:false});
    expect(posts).toHaveLength(1);
  });
});
