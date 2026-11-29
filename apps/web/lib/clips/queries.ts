/** Public clip reads keep their existing shared cache contracts. Private
 * favorites and user state remain separate, uncached owner-scoped paths. */
import { cachedQuery } from '@/lib/cached-query';
import { getClipReadStore, type ClipReadStore } from '@/lib/clips/read-store';
export type { ClipCardRow, ClipWatchData, ClipTalentOption, UserClipState } from './postgres-read-store';
export { favoriteClipCondition } from './postgres-read-store';
import {listFavoriteClips as sourceFavorites,getUserClipState as sourceState} from './postgres-read-store';
import {getNativeWebStore} from '@/lib/db/native-web-context';
import {createD1PrivateClipStore} from './d1-private-store';
export const listFavoriteClips:typeof sourceFavorites=(...args)=>(getNativeWebStore(createD1PrivateClipStore)?.listFavorites??sourceFavorites)(...args);
export const getUserClipState:typeof sourceState=(...args)=>(getNativeWebStore(createD1PrivateClipStore)?.state??sourceState)(...args);
export const listClips = cachedQuery((...args: Parameters<ClipReadStore['listClips']>) => getClipReadStore().listClips(...args), ['clips-feed'], { tags: ['clips'], revalidate: 300 });
export const listClipsForStream = cachedQuery((...args: Parameters<ClipReadStore['listClipsForStream']>) => getClipReadStore().listClipsForStream(...args), ['clips-for-stream'], { tags: ['clips'], revalidate: 300 });
export const listTalentsWithClips = cachedQuery(() => getClipReadStore().listTalentsWithClips(), ['clips-talents'], { tags: ['clips'], revalidate: 600 });
export const listSiblingClips = cachedQuery((...args: Parameters<ClipReadStore['listSiblingClips']>) => getClipReadStore().listSiblingClips(...args), ['clips-siblings'], { tags: ['clips'], revalidate: 300 });
export const listClipsForTalent: ClipReadStore['listClipsForTalent'] = (...args) => getClipReadStore().listClipsForTalent(...args);
export const getClipByPlatformId: ClipReadStore['getClipByPlatformId'] = (...args) => getClipReadStore().getClipByPlatformId(...args);
export const getClipChannelProfile: ClipReadStore['getClipChannelProfile'] = (...args) => getClipReadStore().getClipChannelProfile(...args);
export const listClipsForClipChannel: ClipReadStore['listClipsForClipChannel'] = (...args) => getClipReadStore().listClipsForClipChannel(...args);
export const getSourceStreamCard: ClipReadStore['getSourceStreamCard'] = (...args) => getClipReadStore().getSourceStreamCard(...args);
