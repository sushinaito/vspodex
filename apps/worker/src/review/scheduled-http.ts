import {createReviewerHandler} from './reviewer-http';
import {SCHEDULED_REVIEW_PROTOCOL,scheduledReviewerRequest,type ScheduledReviewerStore} from './scheduled-contracts';
/** Fixed scheduled authority;256KiB accommodates the complete4096-ID scope. */
export function createScheduledReviewerHandler(options:{token?:string;store?:ScheduledReviewerStore}={}) {
  return createReviewerHandler({protocol:SCHEDULED_REVIEW_PROTOCOL,path:'/internal/scheduled-review',responseBytes:262144,disabledError:'scheduled_reviewer_disabled',request:scheduledReviewerRequest},options);
}
