import {YOUTUBE_CLOCK_MS as now} from './youtube-admission-schema.mjs';

// One transient row exists only inside the atomic item replacement batch.
// It is neither a scheduler nor a replay token.
export const playlistSchemaStatements=[
 {id:'playlist-reconcile-guard',sql:'CREATE TABLE app_playlist_reconcile_guard(id INTEGER PRIMARY KEY CHECK(id=1),started_ms INTEGER NOT NULL,expires_ms INTEGER NOT NULL,CHECK(expires_ms>started_ms AND expires_ms<=started_ms+5000)) STRICT'},
 {id:'playlist-reconcile-guard-final',sql:'CREATE TRIGGER app_playlist_reconcile_guard_final BEFORE DELETE ON app_playlist_reconcile_guard BEGIN SELECT CASE WHEN '+now+'<OLD.started_ms OR '+now+'>=OLD.expires_ms THEN RAISE(ABORT,\'expired playlist reconciliation\') END; END'},
];
