import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { schemas, toolDefinitions, type ToolName } from './contracts';
import { createReviewStore, ReviewDeferred } from './store';
import { CorrectionBudgetError } from './budget';
import type {CorrectionDispatch} from './correction-dispatch';

/** Memory-only transport allowance; database admission is durable and separate. */
export class Budget {
  private tokens = 0;
  private at: number;
  constructor(private hourly: number, private now = Date.now, initial = 0) { this.at = now(); this.tokens=initial; }
  private refill() {
    const now = this.now();
    this.tokens = Math.min(this.hourly, this.tokens + Math.max(0,now-this.at)*this.hourly/3_600_000);
    this.at = Math.max(this.at,now);
  }
  retryAfter(count: number) {
    this.refill();
    // Token arithmetic can leave a few ulps above an exact second.
    return Math.max(1,Math.ceil((count-this.tokens)*3600/this.hourly-1e-9));
  }
  take(count: number) {
    this.refill();
    if (this.tokens < count) return false;
    this.tokens -= count;
    return true;
  }
}

export interface CorrectionStore {
  call(name:ToolName,input:unknown):Promise<unknown>;
  close():Promise<void>;
}
export function createCorrectionHandler(options: {
  token?:string; databaseUrl?:string; store?:CorrectionStore; dispatch?:CorrectionDispatch; now?:() => number;
} = {token:process.env.GROK_CORRECTIONS_TOKEN, databaseUrl:process.env.GROK_CORRECTIONS_DATABASE_URL}) {
  const token = options.token;
  // No DATABASE_URL fallback; an operator accidentally supplying postgres fails
  // closed before any database connection opens.
  // Only trusted server composition can supply a native store. Request data
  // never selects a binding or a connection, and injection needs no unused URL.
  let store: CorrectionStore | undefined;
  try {
    if(options.dispatch&&(options.store||typeof options.dispatch.call!=='function'||typeof options.dispatch.close!=='function'||typeof options.dispatch.status!=='function'||typeof options.dispatch.whenIdle!=='function'))throw Error('Invalid trusted correction dispatcher');
    if (token && token.length >= 32)
      store = options.dispatch ?? options.store ?? (options.databaseUrl ? createReviewStore(options.databaseUrl) : undefined);
  }
  catch { /* Malformed or privileged URLs leave the endpoint disabled. */ }
  // Installing a remote MCP and loading its tools can open several connections.
  // These memory-only requests must not inherit the scarce database allowance.
  const transport = new Budget(240,options.now,120);
  const discovery = new Budget(24,options.now,8);
  let busy = false;
  const send = (res:ServerResponse, code:number, value?:unknown, retryAfter?:number) => {
    res.writeHead(code, {'content-type':'application/json','cache-control':'no-store',
      ...(retryAfter ? {'retry-after':String(retryAfter)} : {})});
    res.end(value === undefined ? undefined : JSON.stringify(value));
  };
  return {close:async() => { await store?.close(); }, handle:async(req:IncomingMessage,res:ServerResponse) => {
    if (!store || !token) { send(res,503,{error:'correction_writer_disabled'}); return; }
    const actual = Buffer.from(req.headers.authorization ?? ''), expected = Buffer.from(`Bearer ${token}`);
    if (actual.length !== expected.length || !timingSafeEqual(actual,expected)) { send(res,401,{error:'unauthorized'}); return; }
    // Native Grok is a server client with no Origin; no browser origins are authorized.
    if (req.headers.origin) { send(res,403,{error:'origin_not_allowed'}); return; }
    if (!transport.take(1)) { send(res,429,{error:'transport_budget'},transport.retryAfter(1)); return; }
    if (req.method !== 'POST') { res.setHeader('Allow','POST'); send(res,405); return; }
    const version = req.headers['mcp-protocol-version'];
    if (version && !['2025-03-26','2025-06-18','2025-11-25'].includes(String(version))) { send(res,400,{error:'unsupported_protocol'}); return; }
    if (!req.headers['content-type']?.startsWith('application/json')) { send(res,415); return; }
    const accept = req.headers.accept ?? '';
    if (!accept.includes('application/json') || !accept.includes('text/event-stream')) { send(res,406); return; }
    let message: Record<string, unknown>;
    try {
      if (Number(req.headers['content-length']) > 16384) { send(res,413); req.resume(); return; }
      const chunks:Buffer[] = []; let size = 0;
      req.setTimeout(5000,() => req.destroy());
      for await (const chunk of req) {
        const bytes = Buffer.from(chunk); size += bytes.length;
        if (size > 16384) { send(res,413); req.resume(); return; }
        chunks.push(bytes);
      }
      req.setTimeout(0);
      message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!message || Array.isArray(message) || message.jsonrpc !== '2.0') throw new Error('invalid');
    } catch { if (!res.destroyed) send(res,400,{error:'invalid_request'}); return; }
    const id = message.id;
    if (id === undefined) {
      if (message.method === 'notifications/initialized' || message.method === 'notifications/cancelled') send(res,202);
      else send(res,400,{error:'invalid_notification'});
      return;
    }
    // The id is echoed in the reply, so a string id is bounded by its serialized size (102 bytes, as 100 ASCII characters):
    // escaped or multibyte characters cannot grow tools/list past 16 KiB.
    if (typeof id !== 'number' && (typeof id !== 'string' || Buffer.byteLength(JSON.stringify(id)) > 102)) { send(res,400); return; }
    const reply = (result:unknown) => send(res,200,{jsonrpc:'2.0',id,result});
    const error = (code:number,message:string) => send(res,200,{jsonrpc:'2.0',id,error:{code,message}});
    if (message.method === 'initialize') {
      const requested = (message.params as {protocolVersion?:string})?.protocolVersion;
      reply({protocolVersion:requested && ['2025-03-26','2025-06-18','2025-11-25'].includes(requested) ? requested : '2025-06-18',
        capabilities:{tools:{}},serverInfo:{name:'tsubaki-corrections',version:'1.0.0'}}); return;
    }
    if (message.method === 'ping') { reply({}); return; }
    if (message.method === 'tools/list') {
      if (!discovery.take(1)) {
        const retryAfter = discovery.retryAfter(1);
        send(res,429,{jsonrpc:'2.0',id,error:{code:-32000,message:'discovery_budget',data:{retryAfterSeconds:retryAfter}}},retryAfter);
        return;
      }
      reply({tools:toolDefinitions}); return;
    }
    if (message.method !== 'tools/call') { error(-32601,'Method not found'); return; }
    const params = message.params as {name?:ToolName;arguments?:unknown} | undefined;
    if (typeof params?.name !== 'string' || !Object.hasOwn(schemas,params.name)) { error(-32602,'Unknown correction tool'); return; }
    const parsed = schemas[params.name].safeParse(params.arguments ?? {});
    if (!parsed.success) { error(-32602,'Invalid correction arguments; inspect tools/list'); return; }
    if (busy) { error(-32000,'writer_busy; defer'); return; }
    busy = true;
    try {
      const value = await store.call(params.name,parsed.data);
      const serialized = JSON.stringify(value);
      if (Buffer.byteLength(serialized) > (params.name==='review_find_collaborators'?8192:2048))
        throw new ReviewDeferred('response_limit; verify with native reader');
      reply({content:[{type:'text',text:serialized}]});
    } catch (e) {
      if(e instanceof ReviewDeferred&&e.message==='writer_busy; defer'){error(-32000,'writer_busy; defer');return;}
      if (e instanceof CorrectionBudgetError) {
        const retryAfterSeconds = Math.max(1,Math.ceil((Date.parse(e.detail.retryAt)-(options.now ?? Date.now)())/1000));
        send(res,200,{jsonrpc:'2.0',id,error:{code:-32000,message:e.message,
          data:{...e.detail,retryAfterSeconds}}},retryAfterSeconds);
        return;
      }
      // Do not leak SQL, parameters, connection URLs or arbitrary DB messages.
      const code = (e as {code?:string})?.code;
      const reason = e instanceof ReviewDeferred ? e.message : ['55P03','40001','23505'].includes(code ?? '')
        ? 'concurrent_change; defer' : 'writer_error; verify current state before any future attempt';
      reply({isError:true,content:[{type:'text',text:reason}]});
    } finally { busy = false; }
  }};
}
