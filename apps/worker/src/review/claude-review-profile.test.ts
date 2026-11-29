import {afterEach,expect,it,vi} from 'vitest';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve,dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
const implementation:Record<string,any>=await import(/* @vite-ignore */ './'+'claude-review-profile').catch(()=>({}));
const load=(...args:unknown[])=>implementation.loadClaudeReviewProfile(...args);
const root=resolve(dirname(fileURLToPath(import.meta.url)),'../../../..');
const prefix='docs/automations/grok-second-pass/chatgpt/d1-cloud';
const identity={commit:'a'.repeat(40),dirty:false};
const selected=['PROFILE.md','BATCH.md','SCHEDULED.md','EDITORIAL.md','EVIDENCE.md','COVERAGE.json','SCHEMA.json','POLICY.json'];
const temporary:string[]=[];
const sha=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
function fixture(){const directory=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'claude-review-profile-')));temporary.push(directory);const to=join(directory,prefix);fs.mkdirSync(to,{recursive:true});fs.cpSync(join(root,prefix),to,{recursive:true});return {directory,to};}
afterEach(()=>{vi.restoreAllMocks();for(const directory of temporary.splice(0))fs.rmSync(directory,{recursive:true,force:true});});
it('loads all eight current pinned documents as one stable cache prefix with explicit source identity',()=>{
 const f=fixture(),profile=load(f.directory,identity),manifest=fs.readFileSync(join(f.to,'runtime-manifest.json'));
 expect(profile.commit).toBe(identity.commit);expect(profile.manifestSha256).toBe(sha(manifest));expect(profile.sourceHash).toBe(sha(profile.system));
 expect(Object.keys(profile.fileHashes)).toEqual(selected);expect(Object.isFrozen(profile)).toBe(true);expect(Object.isFrozen(profile.fileHashes)).toBe(true);
 for(const file of selected)expect(profile.system).toContain(fs.readFileSync(join(f.to,file),'utf8'));
 expect(profile.system).toContain('claude-sonnet-5-5');expect(profile.system).toContain('medium');expect(Buffer.byteLength(profile.system)).toBeLessThanOrEqual(32768);
});
it('ships direct worker authority and honest image/coverage rules without the obsolete connector startup',()=>{
 const f=fixture(),profile=load(f.directory,identity);
 for(const file of ['PROFILE.md','BATCH.md','SCHEDULED.md']){const text=fs.readFileSync(join(f.to,file),'utf8');expect(text).not.toContain('review_profile({})');expect(text).not.toContain('withAuthorization');expect(text).not.toContain('Managed OAuth');}
 expect(profile.system).toContain('capture_unavailable');expect(profile.system).toContain('unresolved_visual_debt');expect(profile.system).toContain('raw_name exactly');
 const policy=JSON.parse(fs.readFileSync(join(f.to,'POLICY.json'),'utf8'));expect(policy.storage).toBe('d1');expect(policy.activation).toBe('off');expect(policy.claude.effort).toBe('medium');expect(policy.claude.max_tokens).toBe(4096);
});
it('pins the collaborator-only v0 lane without broad finish or deferred routine authority',()=>{
 const f=fixture(),profile=load(f.directory,identity);
 const policy=JSON.parse(fs.readFileSync(join(f.to,'POLICY.json'),'utf8'));
 const coverage=JSON.parse(fs.readFileSync(join(f.to,'COVERAGE.json'),'utf8'));
 const schema=JSON.parse(fs.readFileSync(join(f.to,'SCHEMA.json'),'utf8'));
 expect(policy.v0.triggers).toEqual(['schedule','go_live','hourly_unresolved']);
 expect(policy.v0.deferred).toEqual(['daily_sweeps','summary','frame_capture','storyboards']);
 expect(coverage.full_review_complete).toBe(false);expect(coverage.batch_finish_succeeded).toBe(false);
 expect(coverage.owed_ids).toBe('all original review_ids exactly once');
 expect(coverage.missing_visual).toContain('pending');expect(coverage.removal_check).toBe('independent fresh second Claude Messages call before CAS and narrow readback');
 expect(schema.model_tools).toEqual(['review_evidence','review_identity_lookup','review_snapshot','review_find_collaborators','review_collaborator']);
 expect(schema.host_owned).toEqual(['claim','scope','collab_stage_report']);
 expect(schema).not.toHaveProperty('mutation_grants');expect(schema).not.toHaveProperty('semantic_operations');
 expect(schema).not.toHaveProperty('read_tables');expect(schema.model_tools).not.toContain('review_finish');
 expect(profile.system).toContain('Gemini/Gemma remains parallel');expect(profile.system).toContain('first-pass');
 expect(profile.system).toContain('No full ten-facet finish');expect(profile.system).toContain('host_revision');expect(profile.system).toContain('expected');
});
it('preserves incomplete missed-phase history and permits only independently checked reversible external rejection',()=>{
 const f=fixture(),profile=load(f.directory,identity);
 const coverage=JSON.parse(fs.readFileSync(join(f.to,'COVERAGE.json'),'utf8')),policy=JSON.parse(fs.readFileSync(join(f.to,'POLICY.json'),'utf8')),schema=JSON.parse(fs.readFileSync(join(f.to,'SCHEMA.json'),'utf8'));
 expect(coverage.statuses).toContain('missed');expect(coverage.missed_phase).toBe('incomplete audit; never reviewed/completed; separate later live obligation');
 expect(policy.v0.external_rejection).toBe('reversible review_status=rejected, preserve identity links, independent fresh second call before CAS/readback');
 expect(schema.correction_receipts.external_rejection).toBe(policy.v0.external_rejection);expect(schema.fixed_identity_lookup.projection).toContain('review_status=approved');
 expect(profile.system).toContain('missed_schedule_phase');expect(profile.system).not.toContain('Unsupported external chip removal remains pending.');
 expect(coverage.full_review_complete).toBe(false);expect(coverage.batch_finish_succeeded).toBe(false);
});
it('checks fresh selected bytes on every workful startup instead of accepting a prior cached profile',()=>{
 const f=fixture();load(f.directory,identity);fs.appendFileSync(join(f.to,'EDITORIAL.md'),'modified after first run');expect(()=>load(f.directory,identity)).toThrow('Claude reviewer source unavailable');
});
it.each([{commit:null,dirty:false},{commit:identity.commit,dirty:true},{commit:identity.commit,dirty:null}])('rejects unverified builds before opening files %j',value=>{
 const f=fixture(),read=vi.spyOn(fs,'openSync');expect(()=>load(f.directory,value)).toThrow('Claude reviewer source unavailable');expect(read).not.toHaveBeenCalled();
});
it.each(['symlink','hardlink','oversize'])('rejects a %s selected file with no native path disclosure',kind=>{
 const f=fixture(),path=join(f.to,'PROFILE.md');fs.unlinkSync(path);if(kind==='symlink')fs.symlinkSync(join(f.to,'BATCH.md'),path);if(kind==='hardlink')fs.linkSync(join(f.to,'BATCH.md'),path);if(kind==='oversize')fs.writeFileSync(path,Buffer.alloc(131073));expect(()=>load(f.directory,identity)).toThrow('Claude reviewer source unavailable');
});
