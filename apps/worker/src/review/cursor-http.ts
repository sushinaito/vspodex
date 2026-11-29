import {createReviewerHandler} from './reviewer-http';
import {CURSOR_REVIEW_PROTOCOL,cursorReviewerRequest,type CursorReviewerStore} from './cursor-contracts';
/** Fixed webhook/batch authority and64KiB response budget. */
export function createCursorReviewerHandler(options:{token?:string;store?:CursorReviewerStore}={}) {
  return createReviewerHandler({protocol:CURSOR_REVIEW_PROTOCOL,path:'/internal/cursor-review',responseBytes:65536,disabledError:'cursor_reviewer_disabled',request:cursorReviewerRequest},options);
}
