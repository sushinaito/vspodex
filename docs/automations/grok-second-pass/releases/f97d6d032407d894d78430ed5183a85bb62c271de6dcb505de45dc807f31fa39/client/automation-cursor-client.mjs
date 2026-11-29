#!/usr/bin/env node
// Fixed protocol client; importing it is inert. No SQL or credential fallback.
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createReviewClient} from './automation-review-client.mjs';
const client=createReviewClient({protocol:'tsukimi-cursor-review/v1',path:'/internal/cursor-review',owned:true,responseBytes:65536,disabledError:'cursor_reviewer_disabled',urlEnv:'CURSOR_REVIEW_URL',tokenEnv:'CURSOR_REVIEW_TOKEN',
  operations:{capabilities:[],claim:[],scope:[],read:['query'],lookup_identities:['query'],find_collaborators:['stream_id','suspects'],party_recheck:['stream_id','external_id','peer_id'],mutate:['mutations'],create_event:['event','members'],upsert_twitch:['evidence'],finish:['succeeded']}});
export const requestCursorReview=client.request;
export const CursorClientError=client.Error;
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))await client.main();
