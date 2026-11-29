import {createNativeDiscovery,nativeDiscoveryOptions,type NativeDiscoveryOptions} from './discovery-native';
import {createD1CorrectionAdmissionStore,createD1CorrectionTools,createD1CorrectionEvent,publishD1CorrectionTwitch,correctD1Classification,reviewD1ExternalIdentity,hideD1ReviewStream,restoreD1ReviewStream,editD1EventMetadata,snapshotD1EventMetadata,editD1TournamentRoster,type ExternalIdentityRequest} from '@tsukimi/db/d1';
import {schemas,READ_ONLY_TOOLS,type ToolName,type Input} from './contracts';
import {createCorrectionAdmission} from './budget';
import {ReviewDeferred} from './errors';
import {CORRECTION_FENCE_SQL,CORRECTION_PROBE_OWNER,CORRECTION_WRITER_OWNER,CORRECTION_WRITER_OWNER_SQL,CORRECTION_WRITER_RENEW_SQL,CORRECTION_WRITER_STALE_MS,CORRECTION_WRITER_TAKEOVER_SQL,correctionWriterReleaseStatements} from '@tsukimi/db/d1/correction-deadline';
import {remoteD1Failure} from '@tsukimi/db/d1/remote';
import type {ProviderTools} from './provider-tools';
import {readClaudeCorrectionContext,type ClaudeCorrectionContext} from './correction-dispatch';

/** Native Grok corrections, selected by trusted composition. Writes stay
 * refused (as a read-only PostgreSQL role refuses them) unless the composition
 * explicitly selects mode 'write'.
 */
/** Each identity action takes exactly its own fields; anything else is refused before admission. */
export function identityRequest(a:Input<'review_external_identity'>):ExternalIdentityRequest {
  const present=(['platform','raw_name','external_streamer_id','expected','value','expected_account','expected_stream'] as const).filter(k=>a[k]!==undefined);
  const scope=a.expected_stream?{expected_stream:a.expected_stream}:{};
  const exactly=(allowed:readonly string[],required:readonly string[])=>present.every(k=>allowed.includes(k))&&required.every(k=>present.includes(k as typeof present[number]));
  if(a.action==='create'&&exactly(['platform','raw_name','value','expected_stream'],['platform','value'])&&(a.value!.platform_handle!==null||a.value!.platform_channel_id!==null)&&(a.raw_name??a.value!.display_name)&&a.expected_stream?.raw_name===undefined)
    return {action:'create',reason:a.reason,platform:a.platform!,...(a.raw_name?{raw_name:a.raw_name}:{}),value:a.value!,...scope};
  if(a.action==='approve'&&exactly(['external_streamer_id','expected_account','expected_stream'],['external_streamer_id']))return {action:'approve',reason:a.reason,external_streamer_id:a.external_streamer_id!,...(a.expected_account?{expected_account:a.expected_account}:{}),...scope};
  if(a.action==='reject'&&exactly(['external_streamer_id'],['external_streamer_id']))return {action:'reject',reason:a.reason,external_streamer_id:a.external_streamer_id!};
  if(a.action==='update'&&exactly(['external_streamer_id','expected','value'],['external_streamer_id','expected','value']))return {action:'update',reason:a.reason,external_streamer_id:a.external_streamer_id!,expected:a.expected!,value:a.value!};
  throw new ReviewDeferred('invalid_identity_request');
}

/** The dispatcher's recovery check: one read proving that no corrections
 * command is in flight. Each one-row command slot holds its id=1 row only
 * while a command runs. Anything but an exact zero count is "not quiet", so
 * writes stay latched. (Commits after the deadline are ruled out by the
 * binding's D1 deadline fence; this is the belt to that brace.) */
export async function correctionsQuiescent(binding:Pick<Parameters<typeof createD1CorrectionTools>[0],'prepare'>):Promise<boolean> {
  const row=await binding.prepare('SELECT (SELECT count(*) FROM app_correction_tool)+(SELECT count(*) FROM app_correction_classification)+(SELECT count(*) FROM app_correction_event)+(SELECT count(*) FROM app_correction_twitch)+(SELECT count(*) FROM app_correction_admission) AS in_flight').first() as unknown;
  return !!row&&typeof row==='object'&&!Array.isArray(row)&&Object.keys(row).join(',')==='in_flight'&&(row as {in_flight:unknown}).in_flight===0;
}

/** A fixed fence refusal: the batch rolled back. Through the D1 bridge it is a
 * fixed diagnostic code; on a local binding, the trigger's own message. */
function fenceRefusal(error:unknown,code:'correction_deadline_passed'|'correction_writer_not_owner'):boolean {
  return remoteD1Failure(error)?.code===code||error instanceof Error&&new RegExp(`^D1_ERROR: ${code}: SQLITE_CONSTRAINT(?: |$)`).test(error.message);
}
/** The fence works: D1 aborts an expired deadline, and a fresh deadline for an
 * owner no process ever holds, through the fence trigger (the statement writes
 * nothing either way). A missing view, a same-named no-op trigger or a transport
 * fault all count as "not proven". */
export async function correctionsFenceHolds(binding:Pick<Parameters<typeof createD1CorrectionTools>[0],'prepare'|'batch'>):Promise<boolean> {
  const refused=async(deadline:number,code:'correction_deadline_passed'|'correction_writer_not_owner')=>{
    try{await binding.batch([binding.prepare(CORRECTION_FENCE_SQL).bind(deadline,CORRECTION_PROBE_OWNER)]);return false;}
    catch(error){return fenceRefusal(error,code);}
  };
  return await refused(1,'correction_deadline_passed')&&await refused(Date.now()+30_000,'correction_writer_not_owner');
}

type WriterBinding=Pick<Parameters<typeof createD1CorrectionTools>[0],'prepare'|'batch'>;
const writerOwner=(owner:string)=>{if(typeof owner!=='string'||!CORRECTION_WRITER_OWNER.test(owner)||owner===CORRECTION_PROBE_OWNER)throw Error('Invalid corrections writer owner');};
/** Take the corrections writer over for `owner`, the fence owner of `binding`: only
 * from itself, a released lease or a stale one, never from a healthy owner. Once it
 * commits, any batch of the previous owner rolls back. Resolves owned, not_owner
 * (another process holds a live lease) or unseeded (no writer row yet); anything
 * else rejects: the claim may have committed. */
export async function claimCorrectionsWriter(binding:WriterBinding,owner:string):Promise<'owned'|'not_owner'|'unseeded'> {
  writerOwner(owner);
  try{await binding.batch([binding.prepare(CORRECTION_WRITER_TAKEOVER_SQL).bind(owner,CORRECTION_WRITER_STALE_MS)]);return 'owned';}
  catch(error){if(!fenceRefusal(error,'correction_writer_not_owner'))throw error;}
  const row=await binding.prepare(CORRECTION_WRITER_OWNER_SQL).first() as unknown;
  if(row===null)return 'unseeded';
  if(!row||typeof row!=='object'||Array.isArray(row)||Object.keys(row).join(',')!=='owner'||typeof (row as {owner:unknown}).owner!=='string')throw Error('Invalid corrections writer row');
  return 'not_owner';
}
/** Renew this process's own lease. not_owner: the lease is gone (taken over). Anything else rejects as unknown. */
export async function renewCorrectionsWriter(binding:WriterBinding,owner:string):Promise<'owned'|'not_owner'> {
  writerOwner(owner);
  try{await binding.batch([binding.prepare(CORRECTION_WRITER_RENEW_SQL).bind(owner)]);return 'owned';}
  catch(error){if(fenceRefusal(error,'correction_writer_not_owner'))return 'not_owner';throw error;}
}
/** Release (shutdown, a failed startup or a clean close): revoke this process, durably, and hand its own lease over,
 * in one batch on the unfenced binding (a fence would refuse the batch that ends its own ownership). After it no
 * batch of this process can commit and no claim of it can take the lease, whatever D1 runs later. */
export async function releaseCorrectionsWriter(binding:Pick<WriterBinding,'prepare'|'batch'>,owner:string):Promise<void> {
  writerOwner(owner);
  await binding.batch(correctionWriterReleaseStatements(binding as never,owner));
}

export function createNativeReviewStore(binding:Parameters<typeof createD1CorrectionTools>[0],options:{discovery?:NativeDiscoveryOptions;mode?:'write'|'report-only';providers?:ProviderTools}={}) {
  const mode=options.mode??'report-only';
  if(mode!=='write'&&mode!=='report-only')throw new Error('Invalid correction reviewer mode');
  const admission=createCorrectionAdmission(createD1CorrectionAdmissionStore(binding));
  const tools=createD1CorrectionTools(binding);
  const discovery=nativeDiscoveryOptions(options.discovery),discover=createNativeDiscovery(binding,discovery);
  const call=async(name:ToolName,input:unknown,context?:ClaudeCorrectionContext):Promise<Record<string,unknown>>=>{
    const args=schemas[name].parse(input);
    const check=()=>context===undefined?undefined:readClaudeCorrectionContext(context,name,args as Record<string,unknown>);
    check();
    // Before admission: a refused write spends no budget and sends no D1 statement.
    if(mode!=='write'&&!READ_ONLY_TOOLS.includes(name))throw new ReviewDeferred('writer_unavailable');
    if(name==='review_external_identity')identityRequest(args as Input<'review_external_identity'>);
    const admitted=await admission(name,args);
    const original=check();
    // Capture the same authority again at the physical D1 call. Prepared
    // statement construction cannot renew the original Claude deadline.
    const nativeStatements=new WeakMap<object,ReturnType<typeof binding.prepare>>();
    const wrap=(statement:ReturnType<typeof binding.prepare>):ReturnType<typeof binding.prepare>=>{
      const native=statement as unknown as Record<string,unknown>,wrapper:Record<string,unknown>={bind:(...values:unknown[])=>wrap(Reflect.apply(native.bind as (...v:unknown[])=>ReturnType<typeof binding.prepare>,statement,values))};
      for(const key of ['all','run','first','raw']){const method=native[key];if(typeof method==='function')wrapper[key]=(...values:unknown[])=>{check();return Reflect.apply(method,statement,values);};}
      const wrapped=Object.freeze(wrapper) as unknown as ReturnType<typeof binding.prepare>;nativeStatements.set(wrapped,statement);return wrapped;
    };
    const guarded=context===undefined?binding:{prepare:(sql:string)=>wrap(binding.prepare(sql)),batch:(statements:Parameters<typeof binding.batch>[0])=>{check();return binding.batch((statements as ReturnType<typeof binding.prepare>[]).map(statement=>nativeStatements.get(statement)??statement));}};
    if(name==='review_capabilities')return {
      role:'grok_bot_corrections',read_only:mode==='write'?'off':'on',project:'projectrefplaceholdr',storage:'d1',
      ready:mode==='write',chips:true,events:true,classification:true,create_event:true,twitch_live:true,identities:true,ended_window_days:7,hide_streams:true,event_metadata:true,tournament_rosters:true,twitch_lookup:!!options.providers?.available.twitch,alerts:!!options.providers?.available.alerts,
      reverse_collaborators:true,reverse_collaborator_youtube:discovery.enabled,budget_policy:admitted.policy,
      unsupported:['arbitrary SQL','streams ended more than 7 days ago','YouTube lifecycle writes','hiding live streams','deleting rows other than saved tournament rosters'],
    };
    if(name==='review_find_collaborators')return(context===undefined?discover:createNativeDiscovery(guarded,discovery))(args as Input<'review_find_collaborators'>);
    if(name==='review_snapshot'||name==='review_collaborator'||name==='review_event_membership')return(context===undefined?tools:createD1CorrectionTools(guarded)).execute(name,args,undefined,name==='review_collaborator'?original:undefined);
    if(name==='review_create_event'){
      const a=args as Input<'review_create_event'>;
      if(!/T[1-9][0-9]*$/.test(a.event.event_tag)||new Set(a.members.map(m=>m.stream_id)).size!==a.members.length)throw new ReviewDeferred('invalid_team_members');
      return createD1CorrectionEvent(binding,{...a.event,detection_method:'collab_overlap'},a.members);
    }
    if(name==='review_classification')return correctD1Classification(binding,args);
    if(name==='review_twitch_live')return publishD1CorrectionTwitch(binding,args);
    if(name==='review_twitch_lookup')return options.providers?options.providers.twitchLookup(args as Input<'review_twitch_lookup'>):{status:'unavailable'};
    if(name==='review_alert')return options.providers?options.providers.alert(args as Input<'review_alert'>):{status:'unavailable',changed:0};
    if(name==='review_hide_stream')return hideD1ReviewStream(binding,args as Input<'review_hide_stream'>) as unknown as Record<string,unknown>;
    if(name==='review_restore_stream')return restoreD1ReviewStream(binding,args as Input<'review_restore_stream'>) as unknown as Record<string,unknown>;
    if(name==='review_event_snapshot')return snapshotD1EventMetadata(binding,args as Input<'review_event_snapshot'>);
    if(name==='review_event_metadata')return editD1EventMetadata(binding,args as Input<'review_event_metadata'>) as unknown as Record<string,unknown>;
    if(name==='review_external_identity')return reviewD1ExternalIdentity(binding,identityRequest(args as Input<'review_external_identity'>)) as unknown as Record<string,unknown>;
    if(name==='review_tournament_roster')return editD1TournamentRoster(binding,args as Input<'review_tournament_roster'>) as unknown as Record<string,unknown>;
    throw new ReviewDeferred('operation_unavailable');
  };
  return {storage:'d1' as const,close:async()=>{},call:(name:ToolName,input:unknown)=>call(name,input),callClaude:(context:ClaudeCorrectionContext,name:ToolName,input:unknown)=>{readClaudeCorrectionContext(context,name,schemas[name].parse(input) as Record<string,unknown>);return call(name,input,context);}};
}
