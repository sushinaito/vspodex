import {getNotesStore} from './store';
export type {MyNoteRow} from './store';

export function listStreamNotesForUser(userProfileId:string,streamId:string){return getNotesStore().listStream(userProfileId,streamId);}
/** /notes shows at most this many (newest first); it says so when the cap is hit. */
export const MY_NOTES_LIMIT=200;
/** Private notes include hidden/inactive streams, preserving the owner's history. */
export function listMyNotes(userProfileId:string,limit=MY_NOTES_LIMIT){return getNotesStore().listMy(userProfileId,limit);}
