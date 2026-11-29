import type {RosterEntry,ExternalEntry} from '../llm-classify-stream';
import type {ExtractedExternal,RosterHandleEntry} from '../extract-external-streamers';

export interface ClassifierRoster {
  roster:RosterEntry[];
  rosterHandles:RosterHandleEntry[];
  externals:ExternalEntry[];
}
export interface ExternalDiscoveryResult {
  id:string;
  firstSeenStreamId:string|null;
  linked:boolean;
  approved:boolean;
}
/** One atomic identity+chip command; no interactive transactions or HTTP. */
export interface NativeClassifierIdentityStore {
  readonly classifierIdentityStorage:'d1';
  loadRoster():Promise<ClassifierRoster>;
  loadHostHandles(channelId:string):Promise<Set<string>>;
  discover(external:ExtractedExternal,hostStreamId:string):Promise<ExternalDiscoveryResult>;
}
