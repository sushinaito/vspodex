/** Explicit native port of public.cast_cr_cup_prediction (0106).
 *
 * The function serializes on the poll row (FOR UPDATE) and decides from one
 * clock read. D1 has no row locks: a batch is the transaction. One INSERT of
 * the singleton command row runs this trigger, which reads the clock once,
 * decides from the state before any write, then applies exactly the writes the
 * decision allows. The same batch's DELETE ... RETURNING hands the decision
 * back and removes the row, so the batch commits all of it or none of it.
 * Only the local/full migration schema installer imports this artifact.
 */
import {INGEST_CLOCK_SQL} from './ingest-schema.mjs';

export const crCupPredictionSourceFingerprints={cast_cr_cup_prediction:'6d85ea947b30a9e280487ab1efd31e83'};
const command='app_cr_cup_prediction_cast',poll='public__cr_cup_prediction_poll',vote='public__cr_cup_prediction_vote',network='public__cr_cup_prediction_network';
const at=`${command}.at`;
// Shift the integer second first so SQLite cannot round a .999999 fraction up.
const shift=(value,interval)=>`(strftime('%Y-%m-%dT%H:%M:%S',substr(${value},1,19),'${interval}')||substr(${value},20))`;
const uuid=v=>`(length(${v})=36 AND substr(${v},9,1)='-' AND substr(${v},14,1)='-' AND substr(${v},19,1)='-' AND substr(${v},24,1)='-' AND length(replace(${v},'-',''))=32 AND ${v} NOT GLOB '*[^0-9a-f-]*')`;
const decided=`(SELECT status FROM ${command} WHERE id=NEW.id)`;
// The first two checks mirror PostgreSQL rejecting the uuid/integer argument
// types before the body runs. `at` is instant := clock_timestamp(); `day` is
// (instant AT TIME ZONE 'Asia/Tokyo')::date (Tokyo has had no DST since 1951).

export const crCupPredictionSchemaStatements=[
 {id:'cr-cup-prediction-cast-command',sql:`CREATE TABLE ${command}(
   id INTEGER PRIMARY KEY CHECK(id=1),scope TEXT,voter TEXT,team INTEGER,network TEXT,at TEXT,day TEXT,
   status TEXT CHECK(status IS NULL OR status IN ('invalid','unavailable','closed','unchanged','limit_reached','rate_limited','updated','full','network_limit','inserted'))
 ) STRICT`},
 {id:'cr-cup-prediction-cast-apply',sql:`CREATE TRIGGER ${command}_apply AFTER INSERT ON ${command} BEGIN
   SELECT CASE WHEN NEW.voter IS NOT NULL AND NOT ${uuid('NEW.voter')} THEN RAISE(ABORT,'invalid input syntax for type uuid') END;
   SELECT CASE WHEN NEW.team NOT BETWEEN -2147483648 AND 2147483647 THEN RAISE(ABORT,'integer out of range') END;
   UPDATE ${command} SET at=${INGEST_CLOCK_SQL} WHERE id=NEW.id;
   UPDATE ${command} SET day=date(substr(at,1,19),'+9 hours') WHERE id=NEW.id;
   UPDATE ${command} SET status=CASE
     WHEN NEW.scope IS NULL OR NEW.scope NOT IN ('production','preview') OR NEW.voter IS NULL
       OR NEW.team IS NULL OR NEW.team NOT BETWEEN 1 AND 20 OR NEW.network IS NULL
       OR NOT (length(NEW.network) BETWEEN 22 AND 64 AND NEW.network NOT GLOB '*[^A-Za-z0-9_-]*') THEN 'invalid'
     WHEN NOT EXISTS(SELECT 1 FROM ${poll} p WHERE p.scope=NEW.scope) THEN 'unavailable'
     WHEN EXISTS(SELECT 1 FROM ${poll} p WHERE p.scope=NEW.scope AND (${at}<p.opens_at OR ${at}>=p.locks_at)) THEN 'closed'
     WHEN EXISTS(SELECT 1 FROM ${vote} v WHERE v.scope=NEW.scope AND v.voter=NEW.voter) THEN (
       SELECT CASE WHEN v.team=NEW.team THEN 'unchanged' WHEN v.saves>=10 THEN 'limit_reached'
         WHEN ${at}<${shift('v.updated_at','+30 seconds')} THEN 'rate_limited' ELSE 'updated' END
       FROM ${vote} v WHERE v.scope=NEW.scope AND v.voter=NEW.voter)
     WHEN EXISTS(SELECT 1 FROM ${poll} p WHERE p.scope=NEW.scope
       AND p.admitted>=CASE WHEN NEW.scope='production' THEN 2000 ELSE 100 END) THEN 'full'
     WHEN EXISTS(SELECT 1 FROM ${poll} p JOIN ${network} n ON n.scope=p.scope
       WHERE p.scope=NEW.scope AND n.network=NEW.network AND n.day=${command}.day AND n.admitted>=p.network_daily_cap) THEN 'network_limit'
     ELSE 'inserted' END WHERE id=NEW.id;
   UPDATE ${vote} SET team=NEW.team,saves=saves+1,updated_at=(SELECT at FROM ${command} WHERE id=NEW.id)
     WHERE scope=NEW.scope AND voter=NEW.voter AND ${decided}='updated';
   INSERT INTO ${vote}(scope,voter,team,updated_at) SELECT scope,voter,team,at FROM ${command} WHERE id=NEW.id AND status='inserted';
   INSERT INTO ${network}(scope,network,day,admitted) SELECT scope,network,day,1 FROM ${command} WHERE id=NEW.id AND status='inserted'
     ON CONFLICT(scope,network,day) DO UPDATE SET admitted=${network}.admitted+1;
   UPDATE ${poll} SET admitted=admitted+1 WHERE scope=NEW.scope AND ${decided}='inserted';
 END`},
];
