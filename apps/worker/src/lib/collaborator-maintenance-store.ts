import type {ExtractedExternal} from './extract-external-streamers';

export type KnownExternalReference = ExtractedExternal & {streamId:string};
/** Explicit inactive boundary; construction never contacts PostgreSQL or D1. */
export interface NativeCollaboratorMaintenanceStore {
  collaboratorMaintenanceStorage:'d1';
  sweepCollabOverlapEvents():Promise<number>;
  attachReverseNamedOrphans():Promise<number>;
  recomputeEventTiming(eventId:string):Promise<void>;
  linkKnownExternalReferences(references:KnownExternalReference[]):Promise<number>;
}
export function isNativeCollaboratorMaintenance(value:unknown):value is NativeCollaboratorMaintenanceStore {
  return (value as NativeCollaboratorMaintenanceStore)?.collaboratorMaintenanceStorage==='d1';
}
