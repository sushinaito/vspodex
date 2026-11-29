// Build constants are inlined by tsup. Development reports unknown rather than
// pretending its runtime start time or an arbitrary environment value is a build.
declare const __WORKER_BUILD_SHA__: string | null;
declare const __WORKER_BUILD_TIME__: string | null;
declare const __WORKER_BUILD_DIRTY__: boolean | null;
export function runtimeIdentity() {
  const sha=typeof __WORKER_BUILD_SHA__==='undefined'?null:__WORKER_BUILD_SHA__;
  const builtAt=typeof __WORKER_BUILD_TIME__==='undefined'?null:__WORKER_BUILD_TIME__;
  const dirty=typeof __WORKER_BUILD_DIRTY__==='undefined'?null:__WORKER_BUILD_DIRTY__;
  return {commit:sha && /^[a-f0-9]{40}$/.test(sha)?sha:null,builtAt,dirty,requiredMigration:'0092_channel_poll_leases'};
}
