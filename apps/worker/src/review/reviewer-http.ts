import {timingSafeEqual} from 'node:crypto';
import type {IncomingMessage,ServerResponse} from 'node:http';
import {CursorReportOnly} from './cursor-contracts';

const REQUEST_BYTES=1048576+1024; // Existing mutation cap plus the fixed envelope.

const UNKNOWN='review_outcome_unknown; verify state before any future attempt';

interface Store<R> {call(request:R):Promise<unknown>;close():Promise<void>}
interface Spec<R> {protocol:string;path:string;responseBytes:number;disabledError:string;request:{safeParse(input:unknown):{success:true;data:R}|{success:false}}}
/** Shared finite transport; trusted factories bind protocol, path and store.
 * Neither factory installs a route, reads credentials or opens a connection.
 */
export function createReviewerHandler<R>(spec:Spec<R>,options:{token?:string;store?:Store<R>}={}) {
  const {token,store}=options;
  const enabled=!!store&&typeof token==='string'&&/^[\x21-\x7e]{32,512}$/.test(token);
  const expected=Buffer.from(`Bearer ${token??''}`);
  let active=0,closing=false,drained:(()=>void)|undefined,closePromise:Promise<void>|undefined;
  const send=(res:ServerResponse,status:number,value:unknown,headers:Record<string,string>={})=>{
    if(res.destroyed)return;
    res.writeHead(status,{'content-type':'application/json','cache-control':'no-store',...headers});
    res.end(JSON.stringify(value));
  };
  return {
    close():Promise<void> {
      closing=true;
      return closePromise??=(async()=>{
        if(active)await new Promise<void>(resolve=>{drained=resolve;});
        await store?.close();
      })();
    },
    async handle(req:IncomingMessage,res:ServerResponse):Promise<void> {
      if(!enabled||closing){send(res,503,{error:spec.disabledError});return;}
      const actual=Buffer.from(req.headers.authorization??'');
      if(actual.length!==expected.length||!timingSafeEqual(actual,expected)){send(res,401,{error:'unauthorized'});return;}
      if(req.headers.origin){send(res,403,{error:'origin_not_allowed'});return;}
      if(req.url!==spec.path){send(res,404,{error:'review_path_invalid'});return;}
      if(req.method!=='POST'){send(res,405,{error:'post_required'},{Allow:'POST'});return;}
      if(req.headers['content-type']?.split(';',1)[0]?.trim().toLowerCase()!=='application/json'){send(res,415,{error:'json_required'});return;}
      if(active>=2){send(res,429,{error:'review_busy; defer'},{'retry-after':'1'});return;}
      active++;
      try {
        let message:unknown;
        try {
          if(Number(req.headers['content-length'])>REQUEST_BYTES){send(res,413,{error:'request_limit'});req.resume();return;}
          const chunks:Buffer[]=[];let bytes=0;
          req.setTimeout(5000,()=>req.destroy());
          for await(const chunk of req){
            const part=Buffer.from(chunk);bytes+=part.length;
            if(bytes>REQUEST_BYTES){send(res,413,{error:'request_limit'});req.resume();return;}
            chunks.push(part);
          }
          message=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
        }catch{send(res,400,{error:'invalid_request'});return;}
        finally{req.setTimeout(0);}
        const parsed=spec.request.safeParse(message);
        if(!parsed.success){send(res,400,{error:'invalid_review_operation'});return;}
        try {
          const result=await store!.call(parsed.data);
          const wire=JSON.stringify({protocol:spec.protocol,result});
          if(result===undefined||Buffer.byteLength(wire)>spec.responseBytes)throw new Error('Invalid review result');
          if(!res.destroyed){res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});res.end(wire);}
        }catch(error){
          if(error instanceof CursorReportOnly)send(res,403,{error:'review_report_only'});
          else send(res,500,{error:UNKNOWN});
        }
      }finally{
        active--;
        if(!active)drained?.();
      }
    },
  };
}
