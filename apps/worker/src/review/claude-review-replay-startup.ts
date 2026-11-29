import type {AnyD1Database} from 'drizzle-orm/d1';
import {createHash} from 'node:crypto';
import {loadClaudeReviewProfile,type ClaudeReviewerBuildIdentity} from './claude-review-profile';
import {createClaudeReviewBudget} from './claude-review-budget';
import {createClaudeReviewReplayStore} from './claude-review-replay-store';
import {CLAUDE_REPLAY_COHORT_HASH,CLAUDE_REPLAY_MANIFEST_HASH,claudeReplaySystem,createClaudeReplayRuntime} from './claude-review-replay-runtime';
import {CLAUDE_REVIEW_NATIVE_SCHEMA_HASH} from './claude-review-schema-pin';

const defaults={profile:loadClaudeReviewProfile,store:createClaudeReviewReplayStore,budget:createClaudeReviewBudget,executor:createClaudeReplayRuntime};
/** Presence reserves the process for replay, even when configuration is OFF or
 * invalid. No failed/finished replay can create ordinary review in this boot. */
export const claudeReviewMode=(env:Readonly<Record<string,string|undefined>>):'current'|'replay'|'ordinary'|'off'|'blocked'=>Object.hasOwn(env,'CLAUDE_REVIEW_CURRENT_ACCEPTANCE_ENABLED')?(Object.hasOwn(env,'CLAUDE_REVIEW_REPLAY_ENABLED')?'blocked':'current'):Object.hasOwn(env,'CLAUDE_REVIEW_REPLAY_ENABLED')?'replay':env.CLAUDE_REVIEW_ENABLED==='on'?'ordinary':'off';
export interface ClaudeReplayStartupOptions {
 binding:Pick<AnyD1Database,'prepare'|'batch'>;identity:{snapshotId:string;catalogHash:string};
 environment:Readonly<Record<string,string|undefined>>;sourceRoot:string;build:ClaudeReviewerBuildIdentity;processNonce:string;
 factories?:Partial<typeof defaults>;
}
/** A private daemon factory. Construction is inert until the explicit replay
 * gate is on; no dependency or source pin is supplied through environment. */
export function createClaudeReplayStartup(options:ClaudeReplayStartupOptions){
 const env=options.environment;
 if(env.CLAUDE_REVIEW_REPLAY_ENABLED!=='on')return Object.freeze({start:async()=>{},close:async()=>{},status:()=>Object.freeze({enabled:false,state:'off',pending:0,physicalCalls:0,completed:0,processNonce:options.processNonce})});
 if(!env.CLAUDE_API_KEY||/[\r\n]/.test(env.CLAUDE_API_KEY)||!/^([0-9a-f]{8})(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(env.CLAUDE_REVIEW_WORKER_ID??'')||!/^[0-9a-f]{32}$/.test(env.CLAUDE_REVIEW_GENERATION??''))throw Error('Claude replay configured without required authority');
 const f={...defaults,...options.factories},build=Object.freeze({...options.build}),profile=f.profile(options.sourceRoot,build),identity=Object.freeze({...options.identity});
 const authority=Object.freeze({workerId:env.CLAUDE_REVIEW_WORKER_ID!,generation:env.CLAUDE_REVIEW_GENERATION!,sourceHash:createHash('sha256').update(claudeReplaySystem(profile.system)).digest('hex')});
 const store=f.store(options.binding,{enabled:true,authority,identity,processNonce:options.processNonce,cohortHash:CLAUDE_REPLAY_COHORT_HASH,manifestHash:CLAUDE_REPLAY_MANIFEST_HASH,commit:profile.commit,profileHash:profile.manifestSha256,schemaHash:CLAUDE_REVIEW_NATIVE_SCHEMA_HASH});
 const budget=f.budget(options.binding,{enabled:true,authority,authorityKind:'lifecycle-v0',replayRetention:true,pilotHistoryRetention:true,nativeRunDeadline:true});
 return f.executor({enabled:true,processNonce:options.processNonce,profile,readProfile:()=>f.profile(options.sourceRoot,build),authority,cohortHash:CLAUDE_REPLAY_COHORT_HASH,manifestHash:CLAUDE_REPLAY_MANIFEST_HASH,store,budget,apiKey:env.CLAUDE_API_KEY,fetchImpl:fetch});
}
