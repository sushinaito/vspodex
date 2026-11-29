import {getNotesStore,type NoteInput} from './store';
import {noteAdmissionLimits} from './limits';
export {NOTE_ALLOCATION_LOCK,NOTE_RESERVED_BYTES,NOTE_OPERATIONAL_RESERVE_BYTES,noteAdmissionLimits,type NoteAdmissionReason} from './limits';

export function allocateNote(input:NoteInput){
 const limits=noteAdmissionLimits();
 return getNotesStore().allocate(input,limits);
}
