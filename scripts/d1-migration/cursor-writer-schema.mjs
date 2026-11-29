import {cursorTwitchSchemaStatements} from './cursor-twitch-schema.mjs';
import {cursorEventSchemaStatements,scheduledEventSchemaStatements} from './cursor-event-schema.mjs';
/** Transient state is inserted, checked and deleted in one atomic D1 batch.
 * No per-request history, lease renewal or global role trigger is installed.
 */
export const cursorWriterSchemaStatements=[{
 id:'cursor-write-context',sql:'CREATE TABLE app_cursor_write(id INTEGER PRIMARY KEY CHECK(id=1),batch_id TEXT NOT NULL,owner_id TEXT NOT NULL,started_ms INTEGER NOT NULL,expected INTEGER NOT NULL CHECK(expected BETWEEN 1 AND 48),changed INTEGER NOT NULL DEFAULT 0 CHECK(changed>=0)) STRICT',
},{
 id:'scheduled-write-context',sql:'CREATE TABLE app_scheduled_write(id INTEGER PRIMARY KEY CHECK(id=1),started_ms INTEGER NOT NULL,expected INTEGER NOT NULL CHECK(expected BETWEEN 1 AND 48),changed INTEGER NOT NULL DEFAULT 0 CHECK(changed>=0)) STRICT',
},...cursorEventSchemaStatements,...scheduledEventSchemaStatements,...cursorTwitchSchemaStatements];
