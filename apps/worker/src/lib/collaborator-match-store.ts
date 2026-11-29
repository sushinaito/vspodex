import type {SqlExecutor} from '@tsukimi/db';
export interface ScoredCollaborator {id:string;score:number}
export interface ExternalNameCandidate {id:string;display_name:string|null;raw_name:string|null;aliases:(string|null)[]|null}

/** Pure matching against a captured, projected D1 catalog. This is not a
 * freshness certificate: the atomic writer must fence this exact catalog. */
export interface PreparedD1CollaboratorMatchStore {
  readonly collaboratorStorage:'prepared-d1';
  readonly catalogJson:string;
  containsChannel(id:string,name:string):Promise<{id:string}[]>;
  scoreChannel(id:string,name:string):Promise<ScoredCollaborator[]>;
  topChannel(name:string,host:string|null):Promise<ScoredCollaborator[]>;
  externalSubstring(name:string,host:string|null):Promise<ExternalNameCandidate[]>;
  topExternal(name:string,host:string|null):Promise<ScoredCollaborator[]>;
}
export type CollaboratorMatchDb=SqlExecutor|PreparedD1CollaboratorMatchStore;
export function isPreparedD1CollaboratorStore(db:CollaboratorMatchDb):db is PreparedD1CollaboratorMatchStore {
  return 'collaboratorStorage' in db && db.collaboratorStorage==='prepared-d1';
}
