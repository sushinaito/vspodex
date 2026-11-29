import {createHash} from 'node:crypto';
import {streamAvailabilitySchemaStatements} from './stream-availability-schema.mjs';

const sha=s=>createHash('sha256').update(s).digest('hex');
const COLUMN='archive_unavailable_at',INDEX='public__stream_archive_unavailable_idx';

/** One file for `wrangler d1 execute <db> --remote --file`: a guard that aborts
 * unless public__stream has neither the column nor the index, then the two
 * additive statements the installer runs (stream-availability-schema.mjs).
 * Remote file import is atomic, so a failure leaves the table as it was, and a
 * rerun after success (or a half-installed state) is refused by the guard. If the
 * client loses the result, run the readback to learn the installed state.
 *
 * Safe on the code live before this PR: no D1 code selects * from public__stream,
 * the ingest INSERT names its columns, and no trigger reads the column (the
 * readback counts any). ADD COLUMN tests its CHECK against every existing row
 * (all NULL), one scan of the table; the index starts empty. */
export function buildStreamAvailabilityUpgrade() {
 const guard=`SELECT CASE WHEN instr((SELECT sql FROM sqlite_master WHERE type='table' AND name='public__stream'),'${COLUMN}')=0`
  +` AND NOT EXISTS(SELECT 1 FROM sqlite_master WHERE name='${INDEX}') THEN 1 ELSE json('stream_availability_upgrade_refused') END`;
 const statements=Object.freeze([guard,...streamAvailabilitySchemaStatements.map(s=>s.sql)]);
 const file=statements.map(s=>s+';').join('\n')+'\n';
 const readback=`SELECT instr((SELECT sql FROM sqlite_master WHERE type='table' AND name='public__stream'),'${COLUMN}')>0 AS column_present,`
  +`(SELECT sql FROM sqlite_master WHERE type='index' AND name='${INDEX}') AS index_sql,`
  +`(SELECT count(*) FROM sqlite_master WHERE type='trigger' AND tbl_name='public__stream' AND instr(sql,'${COLUMN}')>0) AS triggers_reading`;
 return Object.freeze({statements,file,fileSha256:sha(file),readback});
}

/** True only when the column and the exact reviewed index exist and no trigger reads the column. */
export function streamAvailabilityInstalled(row) {
 return row?.column_present===1&&row?.index_sql===streamAvailabilitySchemaStatements[1].sql&&row?.triggers_reading===0;
}

if(import.meta.url===`file://${process.argv[1]}`){
 const upgrade=buildStreamAvailabilityUpgrade(),[,,command,out]=process.argv;
 if(command==='file'&&out){(await import('node:fs')).writeFileSync(out,upgrade.file);console.log(JSON.stringify({file:out,sha256:upgrade.fileSha256}));}
 else if(command==='readback'&&out){(await import('node:fs')).writeFileSync(out,upgrade.readback+';\n');console.log(JSON.stringify({file:out}));}
 else{console.error('usage: node stream-availability-upgrade.mjs file|readback <out.sql>');process.exit(2);}
}
