import {writeFileSync} from 'node:fs';
import {INGEST_CLOCK_SQL} from './ingest-schema.mjs';

/** Reviewer moderation and provider bookkeeping:
 * - app_review_hide marks a stream's current hide as the reviewer's
 *   (review_hide_stream / review_restore_stream). The stream table's
 *   hidden_reason CHECK allows only pipeline reasons, so this ledger is what
 *   marks a hide as the reviewer's. The visibility trigger closes the row as
 *   soon as any writer changes the stream's visibility, so restore never undoes
 *   a later pipeline hide, even one that reuses the same marker.
 * - app_review_hide_event keeps one immutable row per hide (no foreign key) for
 *   the per-day limit.
 * - app_review_provider_use reserves Twitch lookups and alerts durably.
 * - app_review_event_revision holds a random token per event, rewritten on
 *   insert and on any description or banner_hidden change, so event edits
 *   compare a token and never read the stored text back.
 * Additive and idempotent: applied by hand with `wrangler d1 execute --remote
 * --file` before the release that reads it (no migrator; see
 * docs/runbook-migrations.md). */
const TOKEN='lower(hex(randomblob(16)))';
export const REVIEW_HIDE_REASONS=['upstream_gone','duplicate_stream','not_a_stream','wrong_channel'];
export const reviewModerationSchemaStatements=Object.freeze([
 {id:'review-hide-ledger',sql:`CREATE TABLE IF NOT EXISTS app_review_hide(stream_id TEXT PRIMARY KEY NOT NULL REFERENCES public__stream(id) ON DELETE CASCADE ON UPDATE CASCADE,reason TEXT NOT NULL CHECK(reason IN(${REVIEW_HIDE_REASONS.map(r=>`'${r}'`).join(',')})),hidden_at TEXT NOT NULL,restored_at TEXT) STRICT`},
 {id:'review-hide-history',sql:'CREATE TABLE IF NOT EXISTS app_review_hide_event(id INTEGER PRIMARY KEY,stream_id TEXT NOT NULL,hidden_at TEXT NOT NULL) STRICT'},
 {id:'review-hide-history-day',sql:'CREATE INDEX IF NOT EXISTS app_review_hide_event_day ON app_review_hide_event(hidden_at)'},
 {id:'review-hide-visibility',sql:`CREATE TRIGGER IF NOT EXISTS app_review_hide_visibility AFTER UPDATE OF is_hidden,hidden_reason ON public__stream WHEN OLD.is_hidden IS NOT NEW.is_hidden OR OLD.hidden_reason IS NOT NEW.hidden_reason BEGIN UPDATE app_review_hide SET restored_at=${INGEST_CLOCK_SQL} WHERE stream_id=NEW.id AND restored_at IS NULL;END`},
 {id:'review-provider-use',sql:"CREATE TABLE IF NOT EXISTS app_review_provider_use(id INTEGER PRIMARY KEY,kind TEXT NOT NULL CHECK(kind IN('lookup','alert')),key TEXT NOT NULL CHECK(length(key) BETWEEN 1 AND 64),used_at TEXT NOT NULL) STRICT"},
 {id:'review-provider-use-time',sql:'CREATE INDEX IF NOT EXISTS app_review_provider_use_time ON app_review_provider_use(kind,used_at)'},
 {id:'review-provider-use-key',sql:'CREATE INDEX IF NOT EXISTS app_review_provider_use_key ON app_review_provider_use(kind,key,used_at)'},
 {id:'review-event-revision',sql:'CREATE TABLE IF NOT EXISTS app_review_event_revision(event_id TEXT PRIMARY KEY NOT NULL,token TEXT NOT NULL) STRICT'},
 {id:'review-event-revision-insert',sql:`CREATE TRIGGER IF NOT EXISTS app_review_event_revision_insert AFTER INSERT ON public__stream_event BEGIN INSERT OR REPLACE INTO app_review_event_revision(event_id,token) VALUES(NEW.id,${TOKEN});END`},
 {id:'review-event-revision-update',sql:`CREATE TRIGGER IF NOT EXISTS app_review_event_revision_update AFTER UPDATE OF description,banner_hidden ON public__stream_event WHEN OLD.description IS NOT NEW.description OR OLD.banner_hidden IS NOT NEW.banner_hidden BEGIN INSERT OR REPLACE INTO app_review_event_revision(event_id,token) VALUES(NEW.id,${TOKEN});END`},
 // Existing events get their first token (randomblob is evaluated per row).
 {id:'review-event-revision-backfill',sql:`INSERT OR IGNORE INTO app_review_event_revision(event_id,token) SELECT id,${TOKEN} FROM public__stream_event`},
].map(Object.freeze));
const OBJECTS=[['table','app_review_hide'],['table','app_review_hide_event'],['index','app_review_hide_event_day'],['trigger','app_review_hide_visibility'],['table','app_review_provider_use'],['index','app_review_provider_use_time'],['index','app_review_provider_use_key'],['table','app_review_event_revision'],['trigger','app_review_event_revision_insert'],['trigger','app_review_event_revision_update']];
export const reviewModerationReadback=`SELECT json_object(${OBJECTS.map(([type,name])=>`'${name}',(SELECT sql IS NOT NULL FROM sqlite_master WHERE type='${type}' AND name='${name}')`).join(',')}) installed`;

if(import.meta.url===`file://${process.argv[1]}`){
 const [,,command,out]=process.argv;
 if(command==='file'&&out){writeFileSync(out,reviewModerationSchemaStatements.map(s=>s.sql+';').join('\n')+'\n');console.log(JSON.stringify({file:out,statements:reviewModerationSchemaStatements.length}));}
 else if(command==='readback'&&out){writeFileSync(out,reviewModerationReadback+';\n');console.log(JSON.stringify({file:out}));}
 else{console.error('usage: node review-moderation-schema.mjs file|readback <out.sql>');process.exit(2);}
}
