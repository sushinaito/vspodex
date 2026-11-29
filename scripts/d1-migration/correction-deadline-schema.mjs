import {writeFileSync} from 'node:fs';

/** Corrections fence (#1485 review, Oct 11-12). The Render worker's corrections
 * binding ends every D1 batch with
 *   INSERT INTO app_correction_fence(deadline_ms,owner) VALUES(?1,?2)
 * (packages/db/src/d1/correction-deadline.ts). The view stores nothing; its
 * INSTEAD OF trigger aborts, rolling back the whole batch, when D1 runs that
 * last statement after the deadline, when the deadline is not a whole number
 * (D1 binds JavaScript numbers as REAL, so a whole REAL is accepted), or when
 * the owner is not the process holding app_correction_writer; otherwise it
 * renews that owner's lease. A request that D1 queues past its deadline
 * therefore can never commit, nor can one from a process that was replaced or
 * that released the writer.
 *
 * Additive and idempotent (the trigger is dropped and recreated, so an earlier
 * definition is replaced): applied by hand with `wrangler d1 execute --remote
 * --file` before the release that sends it (no migrator; see
 * docs/runbook-migrations.md). The writer row is NOT created here: seed it
 * (`seed`) once the previous worker, which sends no fence, has exited and its
 * D1 work has had time to finish (see the PR's release steps). Until then
 * fenced writes stay refused (the worker reports writer_unseeded). */
const NOW_MS="CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const FENCE_TRIGGER=`CREATE TRIGGER app_correction_fence_check INSTEAD OF INSERT ON app_correction_fence BEGIN SELECT RAISE(ABORT,'correction_deadline_passed') WHERE typeof(NEW.deadline_ms) NOT IN('integer','real') OR NEW.deadline_ms<>CAST(NEW.deadline_ms AS INTEGER) OR NEW.deadline_ms<${NOW_MS}; SELECT RAISE(ABORT,'correction_writer_not_owner') WHERE typeof(NEW.owner)<>'text' OR NEW.owner IS NOT (SELECT owner FROM app_correction_writer WHERE id=1); UPDATE app_correction_writer SET claimed_ms=${NOW_MS} WHERE id=1 AND owner=NEW.owner;END`;
// The trigger is replaced, not kept if present, so an earlier definition is upgraded. While
// it is briefly absent an insert into the view fails, so no fenced batch can commit.
export const correctionDeadlineSchemaStatements=Object.freeze([
 {id:'correction-writer',sql:'CREATE TABLE IF NOT EXISTS app_correction_writer(id INTEGER PRIMARY KEY CHECK(id=1),owner TEXT NOT NULL,claimed_ms INTEGER NOT NULL)'},
 // Released processes (Oct 13, #1497): a takeover by one is refused, so a claim of it that D1 runs after its release
 // takes nothing. Pruned after an hour by the next release.
 {id:'correction-writer-revoked',sql:'CREATE TABLE IF NOT EXISTS app_correction_writer_revoked(owner TEXT PRIMARY KEY,revoked_ms INTEGER NOT NULL) WITHOUT ROWID'},
 {id:'correction-fence-view',sql:'CREATE VIEW IF NOT EXISTS app_correction_fence(deadline_ms,owner) AS SELECT NULL,NULL WHERE 0'},
 {id:'correction-fence-drop',sql:'DROP TRIGGER IF EXISTS app_correction_fence_check'},
 {id:'correction-fence-check',sql:FENCE_TRIGGER},
].map(Object.freeze));
/** Seed the writer row, released (claimed_ms 0), so the serving worker can take it over. */
export const correctionWriterSeed="INSERT OR IGNORE INTO app_correction_writer(id,owner,claimed_ms) VALUES(1,'seed',0)";
const OBJECTS=[['table','app_correction_writer'],['table','app_correction_writer_revoked'],['view','app_correction_fence'],['trigger','app_correction_fence_check']];
// Also whether the installed trigger is exactly the current definition (SQLite keeps the CREATE text).
export const correctionDeadlineReadback=`SELECT json_object(${OBJECTS.map(([type,name])=>`'${name}',(SELECT count(*) FROM sqlite_master WHERE type='${type}' AND name='${name}')`).join(',')},'app_correction_fence_check_current',(SELECT count(*) FROM sqlite_master WHERE type='trigger' AND name='app_correction_fence_check' AND sql='${FENCE_TRIGGER.replaceAll("'","''")}')) installed`;

if(import.meta.url===`file://${process.argv[1]}`){
 const [,,command,out]=process.argv;
 if(command==='file'&&out){writeFileSync(out,correctionDeadlineSchemaStatements.map(s=>s.sql+';').join('\n')+'\n');console.log(JSON.stringify({file:out,statements:correctionDeadlineSchemaStatements.length}));}
 else if(command==='readback'&&out){writeFileSync(out,correctionDeadlineReadback+';\n');console.log(JSON.stringify({file:out}));}
 else if(command==='seed'&&out){writeFileSync(out,correctionWriterSeed+';\n');console.log(JSON.stringify({file:out}));}
 else{console.error('usage: node correction-deadline-schema.mjs file|readback|seed <out.sql>');process.exit(2);}
}
