import { expect, it, vi } from 'vitest';
import type postgres from 'postgres';
import { createCorrectionAdmission } from './budget';

it('caches only exhausted allowances until reset while allowing smaller independent work',async() => {
  let now=0;
  const sql=vi.fn().mockResolvedValueOnce([{admission:{admitted:false,bucket:'rows',period:'hour',
    limit:32,remaining:1,required:3,retryAt:'1970-01-01T01:00:00Z'}}])
    .mockResolvedValue([{admission:{admitted:true,policy:'durable-separate-v1'}}]);
  const admit=createCorrectionAdmission(sql as unknown as postgres.Sql,()=>now);
  await expect(admit('review_create_event',{members:[{},{}]})).rejects.toMatchObject({detail:{required:3}});
  await expect(admit('review_create_event',{members:[{}]})).rejects.toMatchObject({detail:{required:2}});
  expect(sql).toHaveBeenCalledTimes(1);
  expect(await admit('review_collaborator',{})).toMatchObject({admitted:true});
  expect(await admit('review_snapshot',{})).toMatchObject({admitted:true});
  now=3_600_000;
  expect(await admit('review_create_event',{members:[{},{}]})).toMatchObject({admitted:true});
  expect(sql).toHaveBeenCalledTimes(4);
});
