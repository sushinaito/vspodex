// The real-CLI suites spawn a bundled worker whose D1 requests must reach a
// local bridge in front of Miniflare. Since 2026-10-08 the worker sends them
// through undici's own fetch and a dedicated keep-alive Agent
// (apps/worker/src/lib/d1-fetch.ts), which a preload that patches
// globalThis.fetch never sees: the requests went to the fixture origin, and
// every command failed at its first D1 call.
//
// This esbuild plugin keeps the real undici fetch, Agent and pool options and
// replaces only the socket: the Agent built in d1-fetch.ts connects to the
// bridge port instead of the https:// origin. The signed request, its URL and
// its Host header are unchanged.
// - Only d1-fetch.ts gets the replacement; any other undici user is untouched.
// - If the Agent moves to another file, its requests go to the fixture origin
//   again and the suites fail loudly; they never pass without the bridge.
// - The suites' preloads refuse a D1 request sent through globalThis.fetch,
//   so a worker that stops using the dedicated agent fails them as well.
import {fileURLToPath} from 'node:url';
const root=fileURLToPath(new URL('../../',import.meta.url));
export function d1BridgeSocket(port){
 if(!Number.isSafeInteger(port)||port<1)throw Error('Invalid D1 bridge port');
 return {name:'d1-bridge-socket',setup(b){
  b.onResolve({filter:/^undici$/},a=>a.importer===root+'apps/worker/src/lib/d1-fetch.ts'?{path:'undici',namespace:'d1-bridge-socket'}:undefined);
  b.onLoad({filter:/.*/,namespace:'d1-bridge-socket'},()=>({resolveDir:root+'apps/worker',contents:`import {connect} from 'node:net';import {Agent as UndiciAgent} from 'undici';export {fetch} from 'undici';
export class Agent extends UndiciAgent{constructor(options){super({...options,connect:(_,done)=>{const socket=connect(${port},'127.0.0.1'),fail=e=>done(e,null);socket.once('error',fail).once('connect',()=>{socket.off('error',fail);done(null,socket);});}});}}`}));
 }};
}
