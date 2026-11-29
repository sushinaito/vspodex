import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {d1TriggerCaseCompatibility} from './d1-trigger-case-compat.mjs';

test('nested CASE wrapping preserves literals, comments, identifiers and native trigger behavior',()=>{
 const sql=`CREATE TRIGGER t AFTER INSERT ON sample BEGIN
 -- CASE END are comments
 SELECT CASE WHEN NEW.id>0 THEN CASE WHEN NEW.id=1 THEN 'CASE END; ''quote''' ELSE 'x' END ELSE 'y' END;
 /* CASE END */ INSERT INTO audit(value) SELECT CASE WHEN NEW.id=1 THEN 'one' ELSE CASE WHEN NEW.id=2 THEN 'two' ELSE 'other' END END;
 END`;
 const result=d1TriggerCaseCompatibility(sql);
 assert.match(result.sql,/SELECT \(CASE WHEN NEW.id>0 THEN \(CASE/);
 assert.ok(result.sql.includes("'CASE END; ''quote'''"));
 assert.ok(result.sql.endsWith('\n END'));
 assert.equal(result.segments.map(([start,length,suffix])=>sql.slice(start-1,start-1+length)+suffix).join(''),result.sql);
 const outputs=[];
 for(const input of [sql,result.sql]){const db=new DatabaseSync(':memory:');try{db.exec('CREATE TABLE sample(id);CREATE TABLE audit(value)');db.exec(input);db.exec('INSERT INTO sample VALUES(1),(2),(3)');outputs.push(db.prepare('SELECT * FROM audit').all());}finally{db.close();}}
 assert.deepEqual(outputs[0],outputs[1]);
});
test('tokens inside quoted identifiers and literals stay byte exact; unsupported or incomplete inputs refuse',()=>{
 const input='CREATE TRIGGER "CASE" AFTER INSERT ON [END] BEGIN SELECT (CASE WHEN 1 THEN `END` ELSE "CASE" END); END';
 const output=d1TriggerCaseCompatibility(input).sql;
 assert.ok(output.includes('TRIGGER "CASE"'));assert.ok(output.includes('ON [END]'));assert.ok(output.includes('THEN `END` ELSE "CASE"'));
 for(const sql of ['SELECT CASE WHEN 1 THEN 1 END',"CREATE TRIGGER t AFTER INSERT ON x BEGIN SELECT 'oops; END",'CREATE TRIGGER t AFTER INSERT ON x BEGIN SELECT CASE WHEN 1 THEN 1; END','CREATE TRIGGER t AFTER INSERT ON x BEGIN SELECT 1; END -- 未'])assert.throws(()=>d1TriggerCaseCompatibility(sql));
});
