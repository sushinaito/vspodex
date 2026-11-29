import type {FeedbackCategory} from '@/lib/feedback';
import {getNativeWebStore} from '@/lib/db/native-web-context';
import {createD1FeedbackStore} from './d1-store';
import {createPostgresFeedbackStore} from './postgres-store';
export interface FeedbackInput {
 profileId:string|null;category:FeedbackCategory;body:string;ipHash:string;pagePath:string|null;userAgent:string|null;
}
export interface FeedbackRow {
 id:string;category:string;body:string;pagePath:string|null;userAgent:string|null;createdAt:Date;username:string|null;displayName:string|null;
}
export interface FeedbackStore {
 submit(input:FeedbackInput):Promise<boolean>;
 listAdmin():Promise<FeedbackRow[]>;
}
/** Authorization stays at the actual action/page; this only selects storage. */
export function getFeedbackStore():FeedbackStore {
 return getNativeWebStore(createD1FeedbackStore)??createPostgresFeedbackStore();
}
