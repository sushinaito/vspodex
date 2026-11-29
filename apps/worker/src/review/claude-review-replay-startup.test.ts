import {describe,it,expect,vi} from 'vitest';
import {createClaudeReplayStartup,claudeReviewMode} from './claude-review-replay-startup';
import {createHash} from 'node:crypto';
import {CLAUDE_REVIEW_PROFILE_PIN} from './claude-review-profile';
import {CLAUDE_REPLAY_COHORT_HASH,CLAUDE_REPLAY_MANIFEST_HASH,claudeReplaySystem} from './claude-review-replay-runtime';
import {CLAUDE_REVIEW_NATIVE_SCHEMA_HASH} from './claude-review-schema-pin';

describe('private fixed40 replay startup',()=>{
 it('keeps default OFF without loading profile, constructing adapters or reading D1',async()=>{
  const profile=vi.fn(),store=vi.fn(),budget=vi.fn(),executor=vi.fn(),binding={prepare:vi.fn(),batch:vi.fn()};
  const replay=createClaudeReplayStartup({environment:{},processNonce:'00000000-0000-4000-8000-000000000001',binding,identity:{} as never,build:{} as never,sourceRoot:'/does/not/exist',factories:{profile,store,budget,executor}} as never);
  await replay.start();await replay.close();expect(replay.status()).toMatchObject({enabled:false,state:'off',pending:0});
  for(const fn of [profile,store,budget,executor,binding.prepare,binding.batch])expect(fn).not.toHaveBeenCalled();
 });
 it('binds the real source profile and fixed corpus to the same native authority and budget without construction IO',()=>{
  const system='Synthetic shipped profile',p={commit:'a'.repeat(40),manifestSha256:CLAUDE_REVIEW_PROFILE_PIN,sourceHash:hash(system),system,fileHashes:{'SCHEMA.json':'b'.repeat(64)}};
  const profile=vi.fn(()=>p),native={},ledger={},value={start:async()=>{},close:async()=>{},status:()=>({enabled:true,state:'waiting',pending:0})},store=vi.fn((..._args:unknown[])=>native),budget=vi.fn((..._args:unknown[])=>ledger),executor=vi.fn((..._args:unknown[])=>value),binding={prepare:vi.fn(),batch:vi.fn()},identity={snapshotId:'fixture',catalogHash:'e'.repeat(64)},nonce='00000000-0000-4000-8000-000000000001';
  const replay=createClaudeReplayStartup({environment:{CLAUDE_REVIEW_REPLAY_ENABLED:'on',CLAUDE_API_KEY:'synthetic-key',CLAUDE_REVIEW_WORKER_ID:'00000000-0000-4000-8000-000000000002',CLAUDE_REVIEW_GENERATION:'c'.repeat(32)},processNonce:nonce,binding,identity,build:{commit:p.commit,dirty:false},sourceRoot:'/trusted/source',factories:{profile,store,budget,executor}} as never);
  expect(replay).toBe(value);expect(profile).toHaveBeenCalledTimes(1);
  const authority={workerId:'00000000-0000-4000-8000-000000000002',generation:'c'.repeat(32),sourceHash:hash(claudeReplaySystem(system))};
  expect(store.mock.calls[0]).toEqual([binding,{enabled:true,authority,identity,processNonce:nonce,cohortHash:CLAUDE_REPLAY_COHORT_HASH,manifestHash:CLAUDE_REPLAY_MANIFEST_HASH,commit:p.commit,profileHash:p.manifestSha256,schemaHash:CLAUDE_REVIEW_NATIVE_SCHEMA_HASH}]);
  expect(budget.mock.calls[0]).toEqual([binding,{enabled:true,authority,authorityKind:'lifecycle-v0',replayRetention:true,pilotHistoryRetention:true,nativeRunDeadline:true}]);
  expect(executor.mock.calls[0]![0]).toMatchObject({enabled:true,processNonce:nonce,profile:p,authority,store:native,budget:ledger,cohortHash:CLAUDE_REPLAY_COHORT_HASH,manifestHash:CLAUDE_REPLAY_MANIFEST_HASH});
  expect(binding.prepare).not.toHaveBeenCalled();expect(binding.batch).not.toHaveBeenCalled();
 });
 it('selects replay for every present flag so an unavailable or invalid pilot never falls back to ordinary review',()=>{
  for(const value of ['on','off','','invalid'])expect(claudeReviewMode({CLAUDE_REVIEW_ENABLED:'on',CLAUDE_REVIEW_REPLAY_ENABLED:value})).toBe('replay');
  expect(claudeReviewMode({CLAUDE_REVIEW_ENABLED:'on'})).toBe('ordinary');expect(claudeReviewMode({})).toBe('off');
 });
 it('reserves current-native boots for every present flag and refuses conflicting replay flags',()=>{
  for(const value of ['on','off','','invalid']){
   expect(claudeReviewMode({CLAUDE_REVIEW_ENABLED:'on',CLAUDE_REVIEW_CURRENT_ACCEPTANCE_ENABLED:value})).toBe('current');
   for(const replay of ['on','off','','invalid'])expect(claudeReviewMode({CLAUDE_REVIEW_ENABLED:'on',CLAUDE_REVIEW_REPLAY_ENABLED:replay,CLAUDE_REVIEW_CURRENT_ACCEPTANCE_ENABLED:value})).toBe('blocked');
  }
 });
 it('pins the exact generated native installer independently of the profile document',async()=>{
  const modulePath=new URL('../../../../scripts/d1-migration/claude-reviewer-final-upgrade.mjs',import.meta.url).href;
  const {buildClaudeReviewerFinalUpgrade}=await import(/* @vite-ignore */ modulePath);
  const plan=buildClaudeReviewerFinalUpgrade({snapshotId:'fixture',catalogHash:'e'.repeat(64)});
  expect(CLAUDE_REVIEW_NATIVE_SCHEMA_HASH).toBe(plan.schemaHash);expect(CLAUDE_REVIEW_NATIVE_SCHEMA_HASH).not.toBe(CLAUDE_REVIEW_PROFILE_PIN);
 },30_000); // a fresh import of the installer builder took 6.5–7.5 s inside the full worker run (2026-10-26); the default 5 s is too tight on a loaded machine
});
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
