import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Writable} from 'node:stream';
import {writeReviewOutput} from './automation-review-output.mjs';

// Before implementing deadline propagation: the caller's total operation
// budget must include a blocked receipt, with no second delivery attempt.
test('delivery obeys the shorter caller deadline and destroys blocked output',async()=>{
  let writes=0;
  const stream=new Writable({write(_chunk,_encoding,_callback){writes++;}});
  const started=performance.now();
  await assert.rejects(writeReviewOutput(stream,'receipt',{deadlineMs:20}),/review_receipt_output_failed/);
  assert.ok(performance.now()-started<1000,'shorter caller deadline must bound delivery');
  assert.equal(writes,1);assert.equal(stream.destroyed,true);
});
test('already aborted delivery writes nothing and aborting an active delivery stops it',async()=>{
  for(const before of [true,false]){
    let writes=0;const signal=new AbortController();if(before)signal.abort();
    const stream=new Writable({write(_chunk,_encoding,_callback){writes++;signal.abort();}});
    await assert.rejects(writeReviewOutput(stream,'receipt',{signal:signal.signal}),/review_receipt_output_failed/);
    assert.equal(writes,before?0:1);assert.equal(stream.destroyed,true);
  }
});
