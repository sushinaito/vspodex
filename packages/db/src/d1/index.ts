import {drizzle,type AnyD1Database} from 'drizzle-orm/d1';
import * as schema from './schema';
import {sql,type SQLWrapper} from 'drizzle-orm';
export * from './schema';
export {encodeJsonb} from './values';
export * from './youtube-quota';
export * from './youtube-admission';
export * from './youtube-status';
export * from './youtube-features';
export * from './youtube-mode';
export * from './ingest';
export * from './poll-lease';
export * from './worker-queries';
export * from './worker-renewal';
export * from './clip-worker';
export * from './websub';
export {sql,eq,and,or,ne,gt,gte,lt,lte,inArray,notInArray,like,isNull,isNotNull,count,sum} from 'drizzle-orm';
export {unionAll,union,intersect,except} from 'drizzle-orm/sqlite-core';

/** Keep the existing PostgreSQL ordering when optional values are absent. */
export function asc(value:SQLWrapper) {return sql`${value} ASC NULLS LAST`;}
export function desc(value:SQLWrapper) {return sql`${value} DESC NULLS FIRST`;}

/** Explicit binding only: no environment lookup, PostgreSQL connection or fallback. */
export function createD1Db(binding:AnyD1Database) {
  if(!binding||typeof binding.prepare!=='function'||typeof binding.batch!=='function') {
    throw new Error('A native D1 database binding is required');
  }
  const db=drizzle(binding,{schema});
  // Drizzle 0.45 exposes BEGIN/COMMIT callbacks even though D1 cannot span
  // separate calls in an interactive transaction. Reject before any dispatch.
  Object.defineProperty(db,'transaction',{value:()=>{
    throw new Error('D1 does not support interactive transactions; use one atomic batch');
  }});
  return db as Omit<typeof db,'transaction'>;
}
export type D1DB=ReturnType<typeof createD1Db>;
export * from './clip-maintenance';

export * from './scheduled-repair';

export * from './postgres-trigram';

export * from './external-live-queue';

export * from './external-live-finish';
export * from './external-live-cup-start';

export * from './external-history';

export * from './cursor-review';
export * from './cursor-writer';
export * from './correction-admission';
export * from './correction-tools';
export * from './correction-event';
export * from './correction-twitch';
export * from './correction-classification';
export * from './correction-identity';
export * from './correction-moderation';

export * from './discovery';

export * from './cursor-reader';

export * from './cursor-evidence';
export * from './cursor-twitch';

export * from './scheduled-reader';

export * from './song-search';

export {postgresLower,postgresIlikeGlob} from './postgres-trigram';

export {postgresLowerSql} from './postgres-lower-sql.mjs';
export {boundedIlikeSql,D1_PATTERN_BYTES,type BoundedIlike} from './bounded-pattern';

export * from './auth-identity-sync';
export * from './auth-identity';
export {parseClaudeReplayAnswer} from './claude-replay-answer.mjs';
export {CLAUDE_REPLAY_OUTPUT_CONFIG} from './claude-replay-output.mjs';

export {withClaudeReleaseBudgetGuards} from './claude-release-accounting.mjs';
export * from './correction-deadline';
export * from './correction-roster';
export * from './identity-lookup';
export * from './youtube-availability';
export * from './youtube-archive-availability';
