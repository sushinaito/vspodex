import {createPostgresProfileStore, type ProfileStore} from './profile-store';
import {currentNativeWebContext} from '@/lib/db/native-web-context';
import {createD1CallbackProfileStore} from './d1-profile-store';

/** Server callback boundary, invoked only with the successful Supabase code
 * exchange's user. The deployed default stays PostgreSQL. Explicit native
 * composition binds createD1CallbackProfileStore to this verified UUID; a
 * request parameter or editable metadata is never identity evidence. */
export function getCallbackProfileStore(verifiedUser:{id:string}):ProfileStore {
  const native=currentNativeWebContext();
  return native?createD1CallbackProfileStore(native.binding,verifiedUser.id):createPostgresProfileStore();
}
