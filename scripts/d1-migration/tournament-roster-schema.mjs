import {writeFileSync} from 'node:fs';

/** Tournament rosters (Oct 12). One row per team and tier of a tournament (tag "ltk": "Camellia Crown" / "NEXT"),
 * with its aliases (title abbreviations such as "CC NEXT"), members (name and role), public sources, and the search text
 * the lookup matches (tag, team, aliases and member names, NFKC and case-folded, one per line). The daily
 * reviewer saves them through the corrections tool review_tournament_roster
 * (packages/db/src/d1/correction-roster.ts); the instant reviewer reads them with one bounded SELECT.
 *
 * D1 only and additive (no PostgreSQL mirror, no copy-plan table): applied by hand with
 * `wrangler d1 execute --remote --file` before the release that reads it (no migrator; see
 * docs/runbook-migrations.md). A D1 rebuild needs it applied again; the rows are rebuilt by the daily pass. */
export const tournamentRosterSchemaStatements=Object.freeze([
 {id:'tournament-roster',sql:"CREATE TABLE IF NOT EXISTS app_tournament_roster(tag TEXT NOT NULL,team TEXT NOT NULL,tier TEXT NOT NULL,aliases TEXT NOT NULL CHECK(json_valid(aliases)),members TEXT NOT NULL CHECK(json_valid(members)),sources TEXT NOT NULL CHECK(json_valid(sources)),search TEXT NOT NULL,updated_ms INTEGER NOT NULL,PRIMARY KEY(tag,team,tier)) WITHOUT ROWID"},
].map(Object.freeze));
export const tournamentRosterReadback="SELECT json_object('app_tournament_roster',(SELECT count(*) FROM sqlite_master WHERE type='table' AND name='app_tournament_roster')) installed";

if(import.meta.url===`file://${process.argv[1]}`){
 const [,,command,out]=process.argv;
 if(command==='file'&&out){writeFileSync(out,tournamentRosterSchemaStatements.map(s=>s.sql+';').join('\n')+'\n');console.log(JSON.stringify({file:out,statements:tournamentRosterSchemaStatements.length}));}
 else if(command==='readback'&&out){writeFileSync(out,tournamentRosterReadback+';\n');console.log(JSON.stringify({file:out}));}
 else{console.error('usage: node tournament-roster-schema.mjs file|readback <out.sql>');process.exit(2);}
}
