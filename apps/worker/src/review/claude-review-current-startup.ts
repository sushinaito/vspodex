import type {AnyD1Database} from 'drizzle-orm/d1';
import {loadClaudeReviewProfile,type ClaudeReviewerBuildIdentity} from './claude-review-profile';
import {createClaudeCurrentAcceptanceStore} from './claude-review-acceptance-store';
import {createClaudeReviewRuntime} from './claude-review-runtime';
import type {CorrectionDispatch} from './correction-dispatch';
import {CLAUDE_REVIEW_NATIVE_SCHEMA_HASH} from './claude-review-schema-pin';
import type {ClaudeCurrentAuditSink} from './claude-review-current-audit';

const defaults={profile:loadClaudeReviewProfile,store:createClaudeCurrentAcceptanceStore,runtime:createClaudeReviewRuntime};
export interface ClaudeCurrentStartupOptions {
 binding:Pick<AnyD1Database,'prepare'|'batch'>;identity:{snapshotId:string;catalogHash:string};
 environment:Readonly<Record<string,string|undefined>>;sourceRoot:string;build:ClaudeReviewerBuildIdentity;processNonce:string;
 reviewWrites?:string;corrections:CorrectionDispatch;factories?:Partial<typeof defaults>;auditSink?:ClaudeCurrentAuditSink;
}
/** Trusted daemon-only once mode; no caller/env scope, profile, schema or
 * process-incarnation selector and no ordinary fallback in this boot. */
export function createClaudeCurrentStartup(options:ClaudeCurrentStartupOptions){
 const env=options.environment;
 if(Object.hasOwn(env,'CLAUDE_REVIEW_REPLAY_ENABLED'))throw Error('Conflicting Claude qualification modes');
 if(env.CLAUDE_REVIEW_CURRENT_ACCEPTANCE_ENABLED!=='on')return Object.freeze({start:()=>Promise.resolve(),wake:async()=>{},tick:async()=>{},close:async()=>{},status:()=>Object.freeze({enabled:false,state:'off',pending:0,processNonce:options.processNonce})});
 if(!env.CLAUDE_API_KEY||/[\r\n]/.test(env.CLAUDE_API_KEY)||!/^([0-9a-f]{8})(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(env.CLAUDE_REVIEW_WORKER_ID??'')||!/^[0-9a-f]{32}$/.test(env.CLAUDE_REVIEW_GENERATION??'')||options.reviewWrites!=='on')throw Error('Current Claude acceptance configured without required authority');
 const f={...defaults,...options.factories},build=Object.freeze({...options.build}),profile=f.profile(options.sourceRoot,build),identity=Object.freeze({...options.identity}),authority=Object.freeze({workerId:env.CLAUDE_REVIEW_WORKER_ID!,generation:env.CLAUDE_REVIEW_GENERATION!,sourceHash:profile.sourceHash});
 const store=f.store(options.binding,{enabled:true,identity,authority,processNonce:options.processNonce,commit:profile.commit,profileHash:profile.manifestSha256,schemaHash:CLAUDE_REVIEW_NATIVE_SCHEMA_HASH});
 return f.runtime({binding:options.binding,identity,environment:env,build,sourceRoot:options.sourceRoot,reviewWrites:options.reviewWrites,corrections:options.corrections,currentAcceptance:{processNonce:options.processNonce,store,auditSink:options.auditSink}});
}
