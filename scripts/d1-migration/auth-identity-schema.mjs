// Local foundation only. Source deletion capture/delivery and its hosted
// authorization/ordering contract remain required before runtime activation.
export const authIdentityChildTables=Object.freeze([
 'listening_event','stream_note','stream_watch_progress','subtitle_cue_feedback',
 'user_clip_block','user_clip_channel_block','user_clip_favorite','user_favorite',
 'user_feedback','user_music_preference','user_playlist','user_role_assignment',
]);
const uuid=v=>`length(${v})=36 AND substr(${v},9,1)='-' AND substr(${v},14,1)='-' AND substr(${v},19,1)='-' AND substr(${v},24,1)='-' AND length(replace(${v},'-',''))=32 AND ${v} NOT GLOB '*[^0-9a-f-]*'`;

/**
 * Per-account capacity of every account family, as the application enforces it
 * on D1 (review round 1, #7). `cap: null` means no application cap: the family
 * is bounded only by the size of a shared catalog. `evidence` pins each cap to
 * the source that enforces it; the auth-identity suite checks every pin.
 */
export const authIdentityFamilyCapacity=Object.freeze([
 {family:'listening_event',cap:1000,enforcedBy:'record() recycles the 1,000th most recent row instead of inserting (MAX_RECENT_PLAYS)',
  evidence:[['apps/web/lib/listening-history/d1-store.ts','ORDER BY played_at DESC,id DESC LIMIT 1000'],['apps/web/lib/listening-history/d1-store.ts','LIMIT 1 OFFSET 999']]},
 {family:'stream_note',cap:5000,enforcedBy:'note admission trigger refuses at NOTE_MAX_PER_ACCOUNT (default 1,000, configuration maximum 5,000)',
  evidence:[['apps/web/lib/notes/limits.ts',"setting('NOTE_MAX_PER_ACCOUNT', 1_000, 5_000)"],['apps/web/lib/notes/d1-store.ts','integer(limits.account,1,5000)'],['scripts/d1-migration/notes-schema.mjs',"account_count>=${r('limits.account')}"]]},
 {family:'stream_watch_progress',cap:null,enforcedBy:'none: one row per (user, stream) by unique index; bounded only by the stream catalog'},
 {family:'subtitle_cue_feedback',cap:500,enforcedBy:'atomic report insert refuses at MAX_REPORTS_PER_PROFILE',
  evidence:[['apps/web/lib/subtitles/feedback-store.ts','MAX_REPORTS_PER_PROFILE = 500;'],['apps/web/lib/subtitles/d1-feedback-store.ts','${total}<${MAX_REPORTS_PER_PROFILE}']]},
 {family:'user_clip_block',cap:null,enforcedBy:'none: one row per (user, clip video) by unique index; bounded only by the clip catalog'},
 {family:'user_clip_channel_block',cap:null,enforcedBy:'none: one row per (user, clip channel) by unique index; bounded only by the clip channel catalog'},
 {family:'user_clip_favorite',cap:2000,enforcedBy:'atomic favorite insert refuses at MAX_FAVORITES',
  evidence:[['apps/web/lib/clips/d1-private-store.ts','MAX_FAVORITES=2000'],['apps/web/lib/clips/d1-private-store.ts','LIMIT ${MAX_FAVORITES}))<${MAX_FAVORITES}']]},
 {family:'user_favorite',cap:1012,enforcedBy:'atomic follow insert refuses at 1,000 (MAX_FAVORITES_PER_USER); one-time onboarding adds at most 12 more',
  evidence:[['apps/web/lib/favorites/d1-store.ts','LIMIT 1000))<1000'],['apps/web/lib/auth/d1-account-settings-store.ts','values.length>12']]},
 {family:'user_feedback',cap:30,enforcedBy:'atomic feedback admission refuses at MAX_FEEDBACK_PER_PROFILE',
  evidence:[['apps/web/lib/feedback.ts','MAX_FEEDBACK_PER_PROFILE = 30;'],['apps/web/lib/feedback/d1-store.ts',"'profile_total<'+MAX_FEEDBACK_PER_PROFILE"]]},
 {family:'user_music_preference',cap:1,enforcedBy:'primary key (user_id)',primaryKey:['user_id']},
 {family:'user_playlist',cap:100,enforcedBy:'only music and stream playlists are created on D1, each type refused at 50 (MAX_PLAYLISTS_PER_TYPE)',
  evidence:[['apps/web/lib/playlists/d1-allocation-store.ts',"if(value!=='music'&&value!=='stream')throw Error('Unsupported playlist type')"],['apps/web/lib/playlists/d1-allocation-store.ts','HAVING COUNT(*)<50'],['apps/web/lib/playlists/d1-allocation-store.ts','(SELECT COUNT(*) FROM public__user_playlist WHERE user_id=? AND playlist_type=?)<50']]},
 {family:'user_playlist_item',cap:12500,enforcedBy:'50 music playlists x 200 items plus 50 stream playlists x 50 items (atomic item admission)',
  evidence:[['apps/web/lib/playlists/d1-allocation-store.ts',"return type==='music'?200:50;"],['apps/web/lib/playlists/d1-allocation-store.ts','HAVING COUNT(*)<${cap}']]},
 {family:'user_role_assignment',cap:2,enforcedBy:'primary key (user_id, role); the role enum has two values',primaryKey:['user_id','role']},
]);

/**
 * `direct`: an account with at most this many descendant rows is deleted in
 * ONE atomic batch. It covers the sum of every application cap (22,145) with a
 * 2,855-row margin for the three uncapped families.
 * `step`: a larger account is sealed in one atomic batch and then drained in
 * steps that each delete at most this many rows.
 */
export const authIdentityDeletionBounds=Object.freeze({direct:25000,step:5000});
const {direct,step}=authIdentityDeletionBounds;

/** Refuse newly introduced descendants or changed cascade semantics. An
 * unknown family must not bypass the finite deletion admission budget. */
export function assertAuthIdentityCatalog(catalog) {
 const roots=new Set(['auth.users','public.user_profile','public.user_playlist']);
 const actual=[];
 for(const t of catalog.tables)for(const c of t.constraints??[])if(c.kind==='f'&&roots.has(c.refSchema+'.'+c.refTable)){
  actual.push([t.schema+'.'+t.name,c.columns?.join(','),c.refSchema+'.'+c.refTable,c.refColumns?.join(','),c.deleteAction,c.updateAction,c.match,Boolean(c.deferrable)].join('|'));
 }
 const expected=[['public.user_profile','supabase_user_id','auth.users'],['public.user_playlist_item','playlist_id','public.user_playlist'],...authIdentityChildTables.map(n=>['public.'+n,'user_id','public.user_profile'])]
  .map(([table,column,parent])=>[table,column,parent,'id','c','a','s',false].join('|'));
 // Also reject a newly attached deeper descendant even when its parent is
 // already counted. Account cascade work includes that extra family too.
 const descendants=new Set(['public.user_profile','public.user_playlist_item',...authIdentityChildTables.map(n=>'public.'+n)]);
 for(const t of catalog.tables)for(const c of t.constraints??[])if(c.kind==='f'&&descendants.has(c.refSchema+'.'+c.refTable)&&!roots.has(c.refSchema+'.'+c.refTable))throw Error('Auth cascade inventory drift: '+t.schema+'.'+t.name);
 if(JSON.stringify(actual.sort())!==JSON.stringify(expected.sort()))throw Error('Auth cascade inventory drift');
 const capacity=authIdentityFamilyCapacity.map(f=>f.family).sort(),families=[...authIdentityChildTables,'user_playlist_item'].sort();
 if(JSON.stringify(capacity)!==JSON.stringify(families))throw Error('Auth cascade capacity inventory drift');
}

// D1 admits at most five terms per compound select; nest the rest. Nested
// UNION ALL subqueries stay lazy, so the outer LIMIT still stops the scan.
const compound=arms=>arms.length<=5?arms.join(' UNION ALL '):[...arms.slice(0,4),`SELECT 1 FROM (${compound(arms.slice(4))})`].join(' UNION ALL ');
/** Descendant rows of one profile, counted up to `limit`. One lazy compound
 * select whose LIMIT stops the scan, so the probe reads at most about `limit`
 * rows; the playlist-item join comes last and its parents are limited too. */
export function authIdentityDescendantProbe(profile,limit=direct+1) {
 const arms=[...authIdentityChildTables.map(n=>`SELECT 1 FROM public__${n} WHERE user_id=${profile}`),
  `SELECT 1 FROM (SELECT id FROM public__user_playlist WHERE user_id=${profile} LIMIT ${limit}) p JOIN public__user_playlist_item i ON i.playlist_id=p.id`];
 return `(SELECT count(*) FROM (${compound(arms)} LIMIT ${limit}))`;
}

// A sealed profile is parked under a version-8 UUID derived from the operation
// UUID. Supabase Auth issues version-4 user UUIDs, so no verified sign-in can
// ever resolve the parked profile; the sealed rows are unreachable by session.
const parkingKey=op=>`substr(${op},1,14)||'8'||substr(${op},16)`;
// Paths that do not start from the owner's session: the admin feedback list
// shows feedback bodies with the author's name, and a share token publishes a
// playlist with its owner. The seal removes both, and the account guards
// below refuse new ones for a sealed profile (a request already in flight).
const exposureCount=p=>`((SELECT count(*) FROM (SELECT 1 FROM public__user_feedback WHERE user_id=${p} LIMIT ${step+1}))+(SELECT count(*) FROM (SELECT 1 FROM public__user_playlist WHERE user_id=${p} AND share_token IS NOT NULL LIMIT ${step+1})))`;
const closeExposure=(p,guard)=>`DELETE FROM public__user_feedback WHERE rowid IN (SELECT rowid FROM public__user_feedback WHERE user_id=${p} LIMIT ${step})${guard};
 UPDATE public__user_playlist SET share_token=NULL WHERE rowid IN (SELECT rowid FROM public__user_playlist WHERE user_id=${p} AND share_token IS NOT NULL LIMIT ${step})${guard};`;
// Playlists are visited through a window of at most `step` playlists, so a
// step's reads do not grow with the number of playlists an account holds.
const playlistWindow=p=>`(SELECT rowid,id FROM public__user_playlist WHERE user_id=${p} LIMIT ${step})`;
// Drain order: rows that other paths can count go first (admission ceilings
// count all notes, reports and feedback), then playlist items before their
// playlists so a playlist deletion never cascades, then the rest.
const drainFamilies=[
 ['user_feedback'],['stream_note'],['subtitle_cue_feedback'],
 ['user_playlist_item',p=>`SELECT i.rowid FROM ${playlistWindow(p)} p JOIN public__user_playlist_item i ON i.playlist_id=p.id`],
 ['user_playlist',p=>`SELECT p.rowid FROM ${playlistWindow(p)} p WHERE NOT EXISTS(SELECT 1 FROM public__user_playlist_item i WHERE i.playlist_id=p.id)`],
 ...authIdentityChildTables.filter(n=>!['user_feedback','stream_note','subtitle_cue_feedback','user_playlist'].includes(n)).map(n=>[n]),
];
const familyRows=(name,select,p)=>select?select(p):`SELECT rowid FROM public__${name} WHERE user_id=${p}`;
// Items belong to playlists, so no playlist left means no item left.
const drained=p=>authIdentityChildTables.map(name=>`NOT EXISTS(SELECT 1 FROM public__${name} WHERE user_id=${p})`).join(' AND ');
if(JSON.stringify(drainFamilies.map(([n])=>n).sort())!==JSON.stringify([...authIdentityChildTables,'user_playlist_item'].sort()))throw Error('Auth drain family inventory drift');
const sealing='EXISTS(SELECT 1 FROM app_auth_identity WHERE id=NEW.auth_id)';

export const authIdentitySchemaStatements=[
 {id:'auth-identity-bridge',sql:`CREATE TABLE app_auth_identity (id TEXT NOT NULL PRIMARY KEY CHECK (${uuid('id')})) STRICT`},
 {id:'auth-identity-tombstone',sql:`CREATE TABLE app_auth_identity_tombstone (
 auth_id TEXT NOT NULL PRIMARY KEY CHECK (${uuid('auth_id')}),
 profile_id TEXT CHECK (profile_id IS NULL OR (${uuid('profile_id')})),
 operation_id TEXT NOT NULL UNIQUE CHECK (${uuid('operation_id')}),
 deleted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now')||'000Z')
) STRICT`},
 // Exists only while a sealed account above the direct bound is still being
 // drained. drain_id is the parking identity of the sealed profile.
 {id:'auth-identity-drain',sql:`CREATE TABLE app_auth_identity_drain (
 auth_id TEXT NOT NULL PRIMARY KEY CHECK (${uuid('auth_id')}),
 profile_id TEXT NOT NULL UNIQUE CHECK (${uuid('profile_id')}),
 operation_id TEXT NOT NULL UNIQUE CHECK (${uuid('operation_id')}),
 drain_id TEXT NOT NULL UNIQUE CHECK (${uuid('drain_id')}),
 steps INTEGER NOT NULL DEFAULT 0 CHECK (steps>=0),
 budget INTEGER NOT NULL DEFAULT 0 CHECK (budget BETWEEN 0 AND ${step})
) STRICT`},
 ...['INSERT','UPDATE OF id'].map(event=>({id:'auth-identity-deny-'+event,sql:`CREATE TRIGGER app_auth_identity__deny_${event.startsWith('UPDATE')?'update':'insert'} BEFORE ${event} ON app_auth_identity
 WHEN EXISTS(SELECT 1 FROM app_auth_identity_tombstone WHERE auth_id=NEW.id) OR EXISTS(SELECT 1 FROM app_auth_identity_drain WHERE drain_id=NEW.id)
 BEGIN SELECT RAISE(ABORT,'Auth identity permanently deleted'); END`})),
 ...['UPDATE','DELETE'].map(event=>({id:'auth-tombstone-immutable-'+event,sql:`CREATE TRIGGER app_auth_identity_tombstone__immutable_${event.toLowerCase()} BEFORE ${event} ON app_auth_identity_tombstone BEGIN SELECT RAISE(ABORT,'Auth deletion tombstone is immutable'); END`})),
 {id:'auth-tombstone-admit',sql:`CREATE TRIGGER app_auth_identity_tombstone__admit BEFORE INSERT ON app_auth_identity_tombstone BEGIN
 SELECT CASE WHEN EXISTS(SELECT 1 FROM app_auth_identity_tombstone WHERE operation_id=NEW.operation_id AND auth_id<>NEW.auth_id) THEN RAISE(ABORT,'Auth deletion operation identity conflict') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM app_auth_identity_tombstone WHERE auth_id=NEW.auth_id AND (profile_id IS NOT NEW.profile_id OR operation_id<>NEW.operation_id)) THEN RAISE(ABORT,'Auth deletion operation payload conflict') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM app_auth_identity_tombstone WHERE auth_id=NEW.auth_id) THEN RAISE(IGNORE) END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM public__user_profile WHERE supabase_user_id=NEW.auth_id AND id IS NOT NEW.profile_id)
 OR EXISTS(SELECT 1 FROM public__user_profile WHERE id=NEW.profile_id AND supabase_user_id<>NEW.auth_id)
 OR (NEW.profile_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public__user_profile WHERE id=NEW.profile_id AND supabase_user_id=NEW.auth_id) AND NOT EXISTS(SELECT 1 FROM app_auth_identity_tombstone WHERE auth_id=NEW.auth_id AND profile_id=NEW.profile_id))
 THEN RAISE(ABORT,'Auth deletion captured identity pair mismatch') END;
 END`},
 // Direct: an account within the bound loses its identity here, and the
 // foreign keys delete the profile and every account row in this batch.
 // Seal: a larger account keeps its rows but loses every way in, atomically:
 // the profile is re-keyed to its parking identity, the Auth identity is
 // deleted, the admin-visible feedback and share tokens are removed, and the
 // drain record admits bounded steps (app_auth_identity_drain__step).
 {id:'auth-tombstone-cascade',sql:`CREATE TRIGGER app_auth_identity_tombstone__cascade AFTER INSERT ON app_auth_identity_tombstone BEGIN
 DELETE FROM app_auth_identity WHERE id=NEW.auth_id AND (NEW.profile_id IS NULL OR ${authIdentityDescendantProbe('NEW.profile_id')}<=${direct});
 SELECT CASE WHEN ${sealing} AND ${exposureCount('NEW.profile_id')}>${step} THEN RAISE(ABORT,'Auth deletion exceeds the ${step}-row seal bound') END;
 SELECT CASE WHEN ${sealing} AND (EXISTS(SELECT 1 FROM app_auth_identity WHERE id=${parkingKey('NEW.operation_id')}) OR EXISTS(SELECT 1 FROM app_auth_identity_tombstone WHERE auth_id=${parkingKey('NEW.operation_id')}) OR EXISTS(SELECT 1 FROM public__user_profile WHERE supabase_user_id=${parkingKey('NEW.operation_id')})) THEN RAISE(ABORT,'Auth deletion parking identity conflict; use a new operation id') END;
 INSERT INTO app_auth_identity(id) SELECT ${parkingKey('NEW.operation_id')} WHERE ${sealing};
 INSERT INTO app_auth_identity_drain(auth_id,profile_id,operation_id,drain_id) SELECT NEW.auth_id,NEW.profile_id,NEW.operation_id,${parkingKey('NEW.operation_id')} WHERE ${sealing};
 UPDATE public__user_profile SET supabase_user_id=${parkingKey('NEW.operation_id')} WHERE id=NEW.profile_id AND supabase_user_id=NEW.auth_id AND EXISTS(SELECT 1 FROM app_auth_identity_drain WHERE auth_id=NEW.auth_id);
 ${closeExposure('NEW.profile_id',' AND EXISTS(SELECT 1 FROM app_auth_identity_drain WHERE auth_id=NEW.auth_id)')}
 SELECT CASE WHEN EXISTS(SELECT 1 FROM public__user_profile WHERE supabase_user_id=NEW.auth_id) THEN RAISE(ABORT,'Auth deletion seal left a reachable profile') END;
 DELETE FROM app_auth_identity WHERE id=NEW.auth_id;
 END`},
 // Only the seal creates a drain record, for its own tombstone, before the
 // profile is re-keyed; it can never point at a live account.
 {id:'auth-drain-admit',sql:`CREATE TRIGGER app_auth_identity_drain__admit BEFORE INSERT ON app_auth_identity_drain BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM app_auth_identity_tombstone WHERE auth_id=NEW.auth_id AND profile_id=NEW.profile_id AND operation_id=NEW.operation_id)
 OR NEW.drain_id IS NOT ${parkingKey('NEW.operation_id')}
 OR NOT EXISTS(SELECT 1 FROM app_auth_identity WHERE id=NEW.drain_id)
 OR NOT EXISTS(SELECT 1 FROM public__user_profile WHERE id=NEW.profile_id AND supabase_user_id=NEW.auth_id)
 THEN RAISE(ABORT,'Auth deletion drain requires its own sealed barrier') END;
 END`},
 {id:'auth-drain-immutable',sql:`CREATE TRIGGER app_auth_identity_drain__immutable BEFORE UPDATE OF auth_id,profile_id,operation_id,drain_id ON app_auth_identity_drain BEGIN SELECT RAISE(ABORT,'Auth deletion drain is immutable'); END`},
 {id:'auth-drain-finish-only',sql:`CREATE TRIGGER app_auth_identity_drain__finish_only BEFORE DELETE ON app_auth_identity_drain WHEN EXISTS(SELECT 1 FROM app_auth_identity WHERE id=OLD.drain_id) BEGIN SELECT RAISE(ABORT,'Auth deletion drain is not finished'); END`},
 // One step: at most `step` rows across the families in drain order, then,
 // once nothing is left, the parking identity (cascading only the empty
 // profile) and this record. A repeated or late step is a no-op.
 {id:'auth-drain-step',sql:`CREATE TRIGGER app_auth_identity_drain__step AFTER UPDATE OF steps ON app_auth_identity_drain BEGIN
 UPDATE app_auth_identity_drain SET budget=${step} WHERE auth_id=NEW.auth_id;
 ${drainFamilies.map(([name,select])=>`DELETE FROM public__${name} WHERE rowid IN (${familyRows(name,select,'NEW.profile_id')} LIMIT (SELECT budget FROM app_auth_identity_drain WHERE auth_id=NEW.auth_id));
 UPDATE app_auth_identity_drain SET budget=budget-changes() WHERE auth_id=NEW.auth_id;`).join('\n ')}
 DELETE FROM app_auth_identity WHERE id=NEW.drain_id AND ${drained('NEW.profile_id')};
 DELETE FROM app_auth_identity_drain WHERE auth_id=NEW.auth_id AND NOT EXISTS(SELECT 1 FROM app_auth_identity WHERE id=NEW.drain_id);
 END`},
];

/** Created after the application tables (schema.mjs). For a sealed profile,
 * refuse what an in-flight request could still add that a path other than the
 * owner's session can see: a share token or a feedback row. One indexed lookup
 * on these rare writes only; every other account write needs no guard because
 * only the owner's session reaches it and the drain removes it. */
export const authIdentityAccountGuardStatements=[
 ...['INSERT','UPDATE OF share_token'].map(event=>({id:'auth-sealed-share-'+event.split(' ')[0].toLowerCase(),sql:`CREATE TRIGGER app_auth_identity_sealed_share_${event.split(' ')[0].toLowerCase()} BEFORE ${event} ON public__user_playlist
 WHEN NEW.share_token IS NOT NULL AND EXISTS(SELECT 1 FROM app_auth_identity_drain WHERE profile_id=NEW.user_id)
 BEGIN SELECT RAISE(ABORT,'Account is being deleted'); END`})),
 {id:'auth-sealed-feedback',sql:`CREATE TRIGGER app_auth_identity_sealed_feedback BEFORE INSERT ON public__user_feedback
 WHEN NEW.user_id IS NOT NULL AND EXISTS(SELECT 1 FROM app_auth_identity_drain WHERE profile_id=NEW.user_id)
 BEGIN SELECT RAISE(ABORT,'Account is being deleted'); END`},
];
