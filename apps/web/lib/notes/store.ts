import {getNativeWebStore} from '@/lib/db/native-web-context';
import {createD1NotesStore} from './d1-store';
import {createPostgresNotesStore} from './postgres-store';
import type {NoteAdmissionReason} from './limits';
export interface NoteInput {userId:string;streamId:string;body:string;positionSeconds:number|null}
export interface NoteLimits {account:number;stream:number;site:number;databaseBytes:number}
export interface StreamNoteRow {id:string;body:string;positionSeconds:number|null;createdAt:Date}
export interface MyNoteRow extends StreamNoteRow {
 stream:{id:string;title:string;thumbnailUrl:string|null;platform:'youtube'|'twitch';platformVideoId:string;status:'scheduled'|'live'|'ended'};
 channel:{id:string;slug:string;displayName:string;avatarUrl:string|null};
}
export type NoteAllocation={note:{id:string;body:string;positionSeconds:number|null;createdAt:string};error?:never;reason?:never;limit?:never}|{note?:never;error:string;reason:NoteAdmissionReason;limit?:number};
export interface NotesStore {
 allocate(input:NoteInput,limits:NoteLimits):Promise<NoteAllocation>;
 listStream(userId:string,streamId:string):Promise<StreamNoteRow[]>;
 listMy(userId:string,limit:number):Promise<MyNoteRow[]>;
 delete(userId:string,noteId:string):Promise<void>;
}
/** Explicit trusted request context only; no environment or visitor flag. */
export function getNotesStore():NotesStore {return getNativeWebStore(createD1NotesStore)??createPostgresNotesStore();}
