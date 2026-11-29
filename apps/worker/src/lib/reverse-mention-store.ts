import type {NativeCollaboratorMaintenanceStore} from './collaborator-maintenance-store';
import type {HostTokens,ReverseMentionResult} from './link-reverse-mentions';
export interface NativeReverseMentionStore extends NativeCollaboratorMaintenanceStore {
 reverseMentionStorage:'d1';
 linkReverseMentions():Promise<ReverseMentionResult>;
 loadHostTokens():Promise<HostTokens[]>;
}
export function isNativeReverseMentionStore(value:unknown):value is NativeReverseMentionStore {
 return (value as NativeReverseMentionStore)?.reverseMentionStorage==='d1';
}
