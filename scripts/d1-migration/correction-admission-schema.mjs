export const correctionAdmissionSourceFingerprints={admit_grok_correction:'8c361e056a0f41056352a97190b12268'};
const command='app_correction_admission',budget='public__grok_correction_budget';
const req=key=>`(SELECT ${key} FROM ${command} WHERE id=1)`;
export const correctionAdmissionSchemaStatements=[
 {id:'correction-admission-command',sql:`CREATE TABLE ${command}(id INTEGER PRIMARY KEY CHECK(id=1),tool TEXT NOT NULL,units INTEGER NOT NULL,started_ms INTEGER NOT NULL,final_ms INTEGER,bucket TEXT,hour_now TEXT,day_now TEXT,admission TEXT) STRICT`},
 {id:'correction-admission-candidates',sql:`CREATE VIEW app_correction_admission_candidates AS WITH usage AS(
 SELECT b.*,c.hour_now,c.day_now,CASE WHEN b.bucket='rows' THEN c.units ELSE 1 END required,
 CASE b.bucket WHEN 'capabilities' THEN 8 WHEN 'snapshots' THEN 64 ELSE 32 END hour_cap,
 CASE b.bucket WHEN 'capabilities' THEN 64 WHEN 'rows' THEN 768 ELSE 256 END day_cap,
 CASE WHEN b.hour_start<c.hour_now THEN 0 ELSE b.hour_used END used_hour,
 CASE WHEN b.day_start<c.day_now THEN 0 ELSE b.day_used END used_day
 FROM ${command} c CROSS JOIN ${budget} b WHERE c.id=1 AND(b.bucket=c.bucket OR(b.bucket='rows' AND c.units>0))
 ),limits AS(SELECT *,day_start>day_now OR used_day+required>day_cap day_denied,
 hour_start>hour_now OR used_hour+required>hour_cap hour_denied FROM usage)
 SELECT bucket,required,CASE WHEN day_denied THEN 'day' ELSE 'hour' END period,
 CASE WHEN day_denied THEN day_cap ELSE hour_cap END cap,
 max(0,CASE WHEN day_denied THEN day_cap-used_day ELSE hour_cap-used_hour END) remaining,
 CASE WHEN day_denied THEN date(max(day_start,day_now),'+1 day')||'T00:00:00Z'
 ELSE strftime('%Y-%m-%dT%H:%M:%SZ',substr(max(hour_start,hour_now),1,19)||'Z','+1 hour') END retry_at,
 CASE WHEN day_denied THEN date(max(day_start,day_now),'+1 day')||'T00:00:00.000000Z'
 ELSE strftime('%Y-%m-%dT%H:%M:%S',substr(max(hour_start,hour_now),1,19)||'Z','+1 hour')||'.'||substr(max(hour_start,hour_now),21,6)||'Z' END retry_order
 FROM limits WHERE day_denied OR hour_denied`},
 {id:'correction-admission-apply',sql:`CREATE TRIGGER app_correction_admission_apply AFTER INSERT ON ${command} BEGIN
 SELECT CASE WHEN(SELECT count(*) FROM ${budget})<>4 THEN RAISE(ABORT,'Correction budget unavailable') END;
 UPDATE ${command} SET bucket=CASE tool WHEN 'review_capabilities' THEN 'capabilities' WHEN 'review_snapshot' THEN 'snapshots' WHEN 'review_classification' THEN 'corrections' WHEN 'review_collaborator' THEN 'corrections' WHEN 'review_twitch_live' THEN 'corrections' WHEN 'review_event_membership' THEN 'corrections' WHEN 'review_create_event' THEN 'corrections' END,
 hour_now=strftime('%Y-%m-%dT%H:00:00.000000Z',started_ms/1000.0,'unixepoch'),day_now=strftime('%Y-%m-%d',started_ms/1000.0,'unixepoch') WHERE id=1;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM ${command} WHERE id=1 AND(bucket IS NULL OR (bucket<>'corrections' AND units<>0) OR(bucket='corrections' AND tool<>'review_create_event' AND units<>1) OR(tool='review_create_event' AND units NOT BETWEEN 2 AND 17))) THEN RAISE(ABORT,'Invalid correction admission') END;
 UPDATE ${command} SET admission=coalesce((SELECT json_object('admitted',json('false'),'bucket',bucket,'period',period,'limit',cap,'remaining',remaining,'required',required,'retryAt',retry_at)
 FROM app_correction_admission_candidates ORDER BY retry_order DESC,bucket LIMIT 1),json_object('admitted',json('true'),'policy','durable-separate-v1')) WHERE id=1;
 UPDATE ${budget} SET hour_used=CASE WHEN hour_start<${req('hour_now')} THEN 0 ELSE hour_used END+CASE WHEN bucket='rows' THEN ${req('units')} ELSE 1 END,
 day_used=CASE WHEN day_start<${req('day_now')} THEN 0 ELSE day_used END+CASE WHEN bucket='rows' THEN ${req('units')} ELSE 1 END,
 hour_start=${req('hour_now')},day_start=${req('day_now')}
 WHERE json_extract(${req('admission')},'$.admitted')=1 AND(bucket=${req('bucket')} OR(bucket='rows' AND ${req('units')}>0));END`},
 {id:'correction-admission-finish',sql:`CREATE TRIGGER app_correction_admission_finish AFTER UPDATE OF final_ms ON ${command} BEGIN
 SELECT CASE WHEN NEW.final_ms>=NEW.started_ms+3000 OR NEW.admission IS NULL THEN RAISE(ABORT,'Correction admission expired or incomplete') END;
 DELETE FROM ${command} WHERE id=NEW.id;END`},
];
