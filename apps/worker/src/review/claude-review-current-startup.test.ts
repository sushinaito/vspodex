import {expect,it,vi} from 'vitest';
import {CLAUDE_REVIEW_NATIVE_SCHEMA_HASH} from './claude-review-schema-pin';
const module:Record<string,any>=await import(/* @vite-ignore */ './'+'claude-review-current-startup').catch(()=>({}));
const id=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
it('constructs current acceptance only from the trusted shipped profile and one RAM nonce, with default OFF zero IO',async()=>{
 const p={sourceHash:'a'.repeat(64),manifestSha256:'b'.repeat(64),commit:'c'.repeat(40)},profile=vi.fn(()=>p),native={},value={start:async()=>{},close:async()=>{},status:()=>({pending:0})},store=vi.fn((..._args:unknown[])=>native),runtime=vi.fn((..._args:unknown[])=>value),binding={prepare:vi.fn(),batch:vi.fn()},identity={snapshotId:'fixture',catalogHash:'d'.repeat(64)},corrections={},build={commit:p.commit,dirty:false};
 const auditSink=vi.fn(),base={binding,identity,processNonce:id(1),sourceRoot:'/trusted/source',build,reviewWrites:'on',corrections,auditSink,factories:{profile,store,runtime}};
 for(const flag of [undefined,'off','','invalid']){const off=module.createClaudeCurrentStartup({...base,environment:{CLAUDE_REVIEW_CURRENT_ACCEPTANCE_ENABLED:flag}});await off.start();await off.close();expect(off.status()).toMatchObject({enabled:false,state:'off',processNonce:id(1)});}
 for(const fn of [profile,store,runtime,binding.prepare,binding.batch])expect(fn).not.toHaveBeenCalled();
 const environment={CLAUDE_REVIEW_CURRENT_ACCEPTANCE_ENABLED:'on',CLAUDE_REVIEW_ENABLED:'on',CLAUDE_API_KEY:'synthetic-key',CLAUDE_REVIEW_WORKER_ID:id(2),CLAUDE_REVIEW_GENERATION:'e'.repeat(32)};
 expect(module.createClaudeCurrentStartup({...base,environment})).toBe(value);
 expect(store.mock.calls[0]).toEqual([binding,{enabled:true,authority:{workerId:id(2),generation:'e'.repeat(32),sourceHash:p.sourceHash},identity,processNonce:id(1),commit:p.commit,profileHash:p.manifestSha256,schemaHash:CLAUDE_REVIEW_NATIVE_SCHEMA_HASH}]);
 expect(runtime.mock.calls[0]![0]).toMatchObject({binding,identity,environment,sourceRoot:base.sourceRoot,build,reviewWrites:'on',corrections,currentAcceptance:{processNonce:id(1),store:native,auditSink}});expect(binding.prepare).not.toHaveBeenCalled();expect(binding.batch).not.toHaveBeenCalled();expect(auditSink).not.toHaveBeenCalled();
});
