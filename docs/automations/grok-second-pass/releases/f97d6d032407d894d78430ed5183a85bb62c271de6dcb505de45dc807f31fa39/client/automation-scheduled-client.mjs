#!/usr/bin/env node
// Fixed protocol client; importing it is inert. No SQL or credential fallback.
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createReviewClient} from './automation-review-client.mjs';
const client=createReviewClient({protocol:'tsukimi-scheduled-review/v1',path:'/internal/scheduled-review',owned:false,responseBytes:262144,disabledError:'scheduled_reviewer_disabled',urlEnv:'SCHEDULED_REVIEW_URL',tokenEnv:'SCHEDULED_REVIEW_TOKEN',
  operations:{capabilities:[],scope:[],read:['query'],lookup_identities:['query'],find_collaborators:['stream_id','run_id','suspects'],party_recheck:['stream_id','external_id','peer_id','run_id'],mutate:['mutations'],create_event:['event','members'],upsert_twitch:['evidence']}});
export const requestScheduledReview=client.request;
export const ScheduledClientError=client.Error;
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))await client.main();
