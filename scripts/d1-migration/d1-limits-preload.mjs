/**
 * `node --import ./scripts/d1-migration/d1-limits-preload.mjs --test <file>`
 *
 * Makes local Miniflare D1 reject statements that hosted D1 would reject at
 * prepare time (see d1-hosted-limits.mjs). It wraps Miniflare's D1 Durable
 * Object, which every local D1 statement passes through, so SQL sent from Node
 * (mf.getD1Database) and SQL run by a script inside workerd (env.DB) are both
 * checked; a rejected batch runs none of its statements.
 *
 * The hook is lazy: it only patches the miniflare module when something
 * requires it, so suites without Miniflare pay nothing. If Miniflare's D1
 * plugin no longer has the expected shape the preload throws instead of
 * silently not checking; d1-limits-preload.test.mjs proves interception.
 *
 * D1_HOSTED_LIMITS_MODE=report logs `D1_HOSTED_LIMIT_VIOLATION {...}` from the
 * object and lets the statement run (for a whole-suite sweep);
 * D1_HOSTED_LIMITS_REPORT=<file> appends one JSON line per process at exit with
 * how many Miniflare D1 services were wrapped. The default mode is enforce.
 */
import Module from 'node:module';
import {appendFileSync,readFileSync} from 'node:fs';

const STATE=Symbol.for('tsukimi.d1HostedLimits.preload');
const DATABASE_SERVICE='d1:db',DATABASE_MODULE='database.worker.js';
const GUARD_MODULE='d1-hosted-limits-guard.worker.js',LIMITS_MODULE='d1-hosted-limits.mjs';
const MINIFLARE_ENTRY=/[\\/]miniflare[\\/]dist[\\/]src[\\/]index\.js$/;
const EXPORT_PRAGMA='PRAGMA miniflare_d1_export(?,?,?);';

export function d1LimitsPreloadState() {return globalThis[STATE];}

function guardSource(mode) {
  return `import {D1DatabaseObject as Base} from './${DATABASE_MODULE}';
import {d1HostedLimitViolations,formatD1HostedLimitViolation} from './${LIMITS_MODULE}';
export * from './${DATABASE_MODULE}';
const MODE=${JSON.stringify(mode)};
export class D1DatabaseObject extends Base {
  async fetch(request) {
    if(request.method==='POST'&&/^\\/(?:query|execute)\\/?$/.test(new URL(request.url).pathname)) {
      let body;try{body=JSON.parse(await request.clone().text());}catch{body=undefined;}
      for(const query of body===undefined?[]:Array.isArray(body)?body:[body]) {
        if(!query||typeof query.sql!=='string'||query.sql===${JSON.stringify(EXPORT_PRAGMA)})continue;
        const found=d1HostedLimitViolations(query.sql,Array.isArray(query.params)?query.params:[]);
        if(!found.length)continue;
        const message='D1 hosted limit exceeded (local hosted-limit guard): '+found.map(formatD1HostedLimitViolation).join('; ');
        if(MODE==='report'){console.warn('D1_HOSTED_LIMIT_VIOLATION '+JSON.stringify({message,sql:query.sql.slice(0,4000)}));continue;}
        return Response.json({success:false,error:message});
      }
    }
    return super.fetch(request);
  }
}
`;
}

function wrapServices(services,state) {
  const list=Array.isArray(services)?services:services?.services;
  for(const service of list??[]) {
    if(service?.name!==DATABASE_SERVICE)continue;
    const modules=service.worker?.modules;
    const database=Array.isArray(modules)?modules.find(m=>m?.name===DATABASE_MODULE):undefined;
    if(!database||typeof database.esModule!=='string'||!/\bD1DatabaseObject\b/.test(database.esModule)||!/\/(?:query|execute)/.test(database.esModule))
      throw new Error('d1-limits-preload: Miniflare D1 object service changed shape; the hosted-limit guard cannot attach. Update scripts/d1-migration/d1-limits-preload.mjs.');
    if(modules.some(m=>m?.name===GUARD_MODULE))continue;
    service.worker={...service.worker,modules:[{name:GUARD_MODULE,esModule:guardSource(state.mode)},{name:LIMITS_MODULE,esModule:state.limitsSource},...modules]};
    state.guardedServices++;
  }
  return services;
}

function patchMiniflare(miniflare,state) {
  const plugin=miniflare?.D1_PLUGIN;
  if(!plugin||typeof plugin.getServices!=='function')throw new Error('d1-limits-preload: miniflare.D1_PLUGIN.getServices not found; the hosted-limit guard cannot attach. Update scripts/d1-migration/d1-limits-preload.mjs.');
  if(state.plugins.has(plugin))return;
  const original=plugin.getServices;
  plugin.getServices=async function(...args){return wrapServices(await original.apply(this,args),state);};
  state.plugins.add(plugin);state.patchedPlugins++;
}

if(!globalThis[STATE]) {
  const mode=process.env.D1_HOSTED_LIMITS_MODE==='report'?'report':'enforce';
  const state=globalThis[STATE]={mode,patchedPlugins:0,guardedServices:0,plugins:new WeakSet(),
    limitsSource:readFileSync(new URL('./d1-hosted-limits.mjs',import.meta.url),'utf8')};
  const load=Module._load;
  Module._load=function(request,...rest) {
    const exports=load.call(this,request,...rest);
    if(request==='miniflare'||MINIFLARE_ENTRY.test(request))patchMiniflare(exports,state);
    return exports;
  };
  const report=process.env.D1_HOSTED_LIMITS_REPORT;
  if(report)process.on('exit',()=>appendFileSync(report,JSON.stringify({pid:process.pid,argv:process.argv.slice(1),mode,patchedPlugins:state.patchedPlugins,guardedServices:state.guardedServices})+'\n'));
}
