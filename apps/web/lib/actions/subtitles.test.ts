import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  execute: vi.fn(),
  setup: vi.fn(),
  transaction: vi.fn(),
  readObject: vi.fn(),
  storageConfig: vi.fn(),
  requireProfile: vi.fn(),
  consume: vi.fn(),
}));

vi.mock('@tsukimi/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tsukimi/db')>();
  return {
    ...actual,
    getDb: () => ({
      execute: mocks.execute,
      transaction: mocks.transaction,
      update: vi.fn(() => ({
        set: vi.fn(() => ({ where: vi.fn() })),
      })),
    }),
  };
});

vi.mock('@/lib/auth/session', () => ({ getSession: vi.fn() }));
vi.mock('./kernel', () => ({ requireProfile: mocks.requireProfile }));
vi.mock('@/lib/security/rate-limit', () => ({ consume: mocks.consume }));

vi.mock('@tsukimi/db/subtitle-objects',async original=>({...await original<typeof import('@tsukimi/db/subtitle-objects')>(),readSubtitleObject:mocks.readObject,storageConfig:mocks.storageConfig}));

import { reportSubtitleFeedbackAction } from './subtitles';

beforeEach(() => {
  mocks.setup.mockResolvedValue([]);
  mocks.transaction.mockImplementation(async (work) => work({
    execute: (fragment: Parameters<PgDialect['sqlToQuery']>[0]) => {
      const text = new PgDialect().sqlToQuery(fragment).sql;
      return text.includes('WITH selected_revision') ? mocks.execute(fragment) : mocks.setup(fragment);
    },
  }));
});

const source = readFileSync(fileURLToPath(new URL('./subtitles.ts', import.meta.url)), 'utf8');
const revision = '8d5247c1-97a6-4488-b36e-c40c1cf2bb40';
const validInput = {
  platform: 'youtube' as const,
  videoId: 'abcdefghijk',
  trackRevision: revision,
  targetLang: 'zh-Hant',
  cueStartMs: 12_345,
  cueEndMs: 15_678,
  reason: 'translation' as const,
};

/** The usage columns the statement returns alongside its flags. */
function usage(over: Partial<{ on_video: number | string; total: number | string; total_rows: number | string }> = {}) {
  return { on_video: 3, total: 12, total_rows: '250', ...over };
}

describe('subtitle actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireProfile.mockResolvedValue({ id: '12ca7634-5990-48bf-9fb7-fb363d5318dc' });
    mocks.consume.mockReturnValue({ allowed: true });
    mocks.execute.mockResolvedValue([{ ...usage(), found: true, inserted: true, already: false }]);
  });

  it('never revalidates the watch page after acknowledgement or feedback', () => {
    expect(source).not.toMatch(/from\s+['"]next\/cache['"]/);
    expect(source).not.toMatch(/\brevalidate(Path|Tag)\s*\(/);
  });

  it('requires authentication before validation or database work', async () => {
    mocks.requireProfile.mockRejectedValueOnce(new Error('Not signed in.'));

    await expect(reportSubtitleFeedbackAction(validInput)).rejects.toThrow('Not signed in.');
    expect(mocks.consume).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it('rejects malformed revisions before consuming rate-limit capacity', async () => {
    await expect(
      reportSubtitleFeedbackAction({ ...validInput, trackRevision: 'current' }),
    ).resolves.toEqual({ ok: false, error: 'Invalid subtitle feedback.' });
    expect(mocks.consume).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it('accepts cues beyond 24 hours while enforcing the PostgreSQL integer ceiling', async () => {
    await expect(
      reportSubtitleFeedbackAction({
        ...validInput,
        cueStartMs: 100_000_000,
        cueEndMs: 100_001_000,
      }),
    ).resolves.toEqual({ ok: true });
    expect(mocks.execute).toHaveBeenCalledOnce();

    vi.clearAllMocks();
    mocks.requireProfile.mockResolvedValue({ id: '12ca7634-5990-48bf-9fb7-fb363d5318dc' });
    await expect(
      reportSubtitleFeedbackAction({
        ...validInput,
        cueStartMs: 2_147_483_646,
        cueEndMs: 2_147_483_648,
      }),
    ).resolves.toEqual({ ok: false, error: 'Invalid subtitle feedback.' });
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it('enforces the per-profile report rate limit before querying', async () => {
    mocks.consume.mockReturnValueOnce({ allowed: false });

    await expect(reportSubtitleFeedbackAction(validInput)).resolves.toEqual({
      ok: false,
      error: 'Too many reports. Please try again later.',
    });
    expect(mocks.consume).toHaveBeenCalledWith(
      'subtitle-feedback:12ca7634-5990-48bf-9fb7-fb363d5318dc',
      12,
      60_000,
    );
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it('resolves the submitted revision from current or retained history in one statement', async () => {
    await expect(reportSubtitleFeedbackAction(validInput)).resolves.toEqual({ ok: true });

    expect(mocks.execute).toHaveBeenCalledOnce();
    const fragment = mocks.execute.mock.calls[0]?.[0] as Parameters<
      PgDialect['sqlToQuery']
    >[0];
    const query = new PgDialect().sqlToQuery(fragment);
    const text = query.sql;
    expect(text).toContain('FROM subtitle_track st');
    expect(text).toContain('FROM subtitle_track_revision history');
    expect(text).toContain('jsonb_to_recordset(coalesce(st.cues,');
    expect(text).toContain('track_revision');
    expect(text).toMatch(/ON CONFLICT \([\s\S]*track_revision,[\s\S]*reason[\s\S]*\)/);
    // current track, retained history, and the duplicate check
    expect(query.params.filter((value) => value === revision)).toHaveLength(3);
  });

  it('rejects a cue that does not exist in the submitted revision', async () => {
    mocks.execute.mockResolvedValueOnce([{ ...usage(), found: false, inserted: false, already: false }]);

    await expect(reportSubtitleFeedbackAction(validInput)).resolves.toEqual({
      ok: false,
      error: 'Subtitle line not found.',
    });
  });

  it('treats an identical retry as success when the unique insert is a no-op', async () => {
    mocks.execute.mockResolvedValueOnce([{ ...usage(), found: true, inserted: false, already: true }]);

    await expect(reportSubtitleFeedbackAction(validInput)).resolves.toEqual({ ok: true });
  });

  it('refuses a new report once a per-video, per-profile or table-wide ceiling is reached', async () => {
    const refused = { ok: false, error: 'Report limit reached for this account or video.' };
    for (const over of [{ on_video: 40 }, { total: 500 }, { total_rows: '30000' }]) {
      mocks.execute.mockResolvedValueOnce([
        { ...usage(over), found: true, inserted: false, already: false },
      ]);
      await expect(reportSubtitleFeedbackAction(validInput)).resolves.toEqual(refused);
    }
  });

  it('returns a retryable response without inserting when the capacity guard times out', async () => {
    mocks.setup.mockRejectedValueOnce(new Error('canceling statement due to lock timeout'));
    expect(await reportSubtitleFeedbackAction(validInput)).toEqual({
      ok:false, error:'Subtitle feedback is temporarily unavailable. Please try again later.',
    });
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.transaction).toHaveBeenCalledOnce();
    expect(mocks.readObject).not.toHaveBeenCalled();
  });

  it('treats a concurrent identical report as success, not as a ceiling', async () => {
    // Found, under every ceiling, yet neither inserted nor pre-existing in
    // the statement's snapshot: the other request won the unique index.
    mocks.execute.mockResolvedValueOnce([{ ...usage(), found: true, inserted: false, already: false }]);

    await expect(reportSubtitleFeedbackAction(validInput)).resolves.toEqual({ ok: true });
  });

  it('bounds stored rows in the same statement as the insert', async () => {
    await reportSubtitleFeedbackAction(validInput);

    const fragment = mocks.execute.mock.calls[0]?.[0] as Parameters<
      PgDialect['sqlToQuery']
    >[0];
    const query = new PgDialect().sqlToQuery(fragment);
    expect(query.sql).toMatch(/usage AS \([\s\S]*count\(\*\) FILTER/);
    expect(query.sql).toMatch(/WHERE NOT EXISTS \(SELECT 1 FROM already\)[\s\S]*usage\.on_video < \$\d+[\s\S]*usage\.total < \$\d+[\s\S]*usage\.total_rows < \$\d+/);
    expect(query.sql).toContain('(SELECT count(*) FROM subtitle_cue_feedback) AS total_rows');
    // The ceilings are bound as parameters, so the numbers here are the
    // contract: 40 reports per video, 500 per profile, 30,000 in the table.
    expect(query.params).toContain(40);
    expect(query.params).toContain(500);
    expect(query.params).toContain(30_000);
  });
});

describe('object-backed subtitle feedback',()=>{
 const hash='a'.repeat(64);
 const metadata={payloadKey:`v1/${hash}.json`,payloadSha256:hash,payloadBytes:200,cueCount:1};
 const absent={...usage(),found:false,inserted:false,already:false,object:metadata};
 beforeEach(()=>{
  vi.clearAllMocks();mocks.requireProfile.mockResolvedValue({id:'12ca7634-5990-48bf-9fb7-fb363d5318dc'});mocks.consume.mockReturnValue({allowed:true});mocks.storageConfig.mockReturnValue({origin:'https://test.invalid',key:'test'});
  mocks.readObject.mockResolvedValue({cues:[{s:12345,e:15678,ja:'server source',zh:'server translation'}]});
 });
 it('precharges the global byte allowance then rechecks the exact revision before inserting server text',async()=>{
  mocks.execute.mockResolvedValueOnce([absent]).mockResolvedValueOnce([{allowed:true}]).mockResolvedValueOnce([{...usage(),found:true,inserted:true,already:false}]);
  expect(await reportSubtitleFeedbackAction({...validInput,translatedText:'forged'} as typeof validInput)).toEqual({ok:true});
  expect(mocks.execute).toHaveBeenCalledTimes(3);expect(mocks.readObject).toHaveBeenCalledOnce();
  const q=new PgDialect().sqlToQuery(mocks.execute.mock.calls[2]![0]);
  expect(q.params).toContain(hash);expect(q.params).toContain(JSON.stringify([{s:12345,e:15678,ja:'server source',zh:'server translation'}]));expect(JSON.stringify(q.params)).not.toContain('forged');
 });
 it('never downloads or writes when the global allowance denies admission',async()=>{
  mocks.execute.mockResolvedValueOnce([absent]).mockResolvedValueOnce([{allowed:false}]);expect(await reportSubtitleFeedbackAction(validInput)).toMatchObject({ok:false});expect(mocks.readObject).not.toHaveBeenCalled();expect(mocks.execute).toHaveBeenCalledTimes(2);
 });
 it('never inserts if integrity/read fails or revision disappears after HTTP',async()=>{
  mocks.execute.mockResolvedValueOnce([absent]).mockResolvedValueOnce([{allowed:true}]);mocks.readObject.mockRejectedValueOnce(new Error('hash mismatch'));
  expect(await reportSubtitleFeedbackAction(validInput)).toMatchObject({ok:false});expect(mocks.execute).toHaveBeenCalledTimes(2);
  mocks.execute.mockResolvedValueOnce([absent]).mockResolvedValueOnce([{allowed:true}]).mockResolvedValueOnce([{...absent,object:null}]);
  expect(await reportSubtitleFeedbackAction(validInput)).toEqual({ok:false,error:'Subtitle line not found.'});
 });
 it('reuses an existing report and refuses capped accounts without downloading',async()=>{
  mocks.execute.mockResolvedValueOnce([{...absent,already:true}]);expect(await reportSubtitleFeedbackAction(validInput)).toEqual({ok:true});
  mocks.execute.mockResolvedValueOnce([{...absent,total:500}]);expect(await reportSubtitleFeedbackAction(validInput)).toMatchObject({ok:false,error:'Report limit reached for this account or video.'});expect(mocks.readObject).not.toHaveBeenCalled();expect(mocks.execute).toHaveBeenCalledTimes(2);
 });
});
