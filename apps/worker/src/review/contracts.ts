import { z } from 'zod';
// The roster module alone (no D1 index): the contracts stay a light, self-contained module.
import { foldRosterText } from '@tsukimi/db/d1/correction-roster';

const uuid = z.string().uuid();
const hash = z.string().regex(/^[a-f0-9]{32}$/);
const text = z.string().trim().min(1).max(400);
const nullableText = z.string().max(200).nullable();
const link = z.object({ matched_channel_id: uuid.nullable(), external_streamer_id: uuid.nullable(),
  review_status: z.enum(['pending', 'approved', 'rejected']) }).strict();
const classification = z.object({ stream_type: z.string().min(1).max(40),
  game_canonical: nullableText, resolved_topic_slug: nullableText }).strict();
const member = z.object({ stream_id: uuid, expected_event_id: uuid.nullable(),
  expected_added_reason: z.string().max(200).nullable(),
  expected_added_at: z.string().datetime({ offset: true }).nullable() }).strict();
const base = { stream_id: uuid, host_revision: hash, reason: text };
const broadcastId = z.string().regex(/^[0-9]{1,32}$/);
const twitchTarget = z.object({external_streamer_id:uuid,broadcast_id:broadcastId}).strict();
// Event descriptions are a JSON object keyed by locale.
const eventDescription = (max:number) => z.object({ en: z.string().trim().min(1).max(max).optional(), ja: z.string().trim().min(1).max(max).optional(),
  'zh-Hans': z.string().trim().min(1).max(max).optional(), 'zh-Hant': z.string().trim().min(1).max(max).optional() }).strict();
const identityPlatform = z.enum(['youtube','twitch']);
const identityText = (max:number) => z.string().trim().min(1).max(max);
// An account key: no whitespace or URL syntax. Per-platform formats are checked by the writer.
const identityAccount = (max:number) => identityText(max).regex(/^[^\s\/?#@:%]+$/);
// Public links are not accepted: the writer derives them from platform plus handle or channel id.
const identityProfile = z.object({ display_name: identityText(100).nullable(), aliases: z.array(identityText(100)).max(12),
  platform_handle: identityAccount(100).nullable(), platform_channel_id: identityAccount(64).nullable(),
  secondary_platform: identityPlatform.nullable(), secondary_handle: identityAccount(100).nullable(), secondary_channel_id: identityAccount(64).nullable() }).strict();

// The account an approval was checked against, compared exactly as stored (legacy values included); the identity must have no secondary account.
const identityExpectedAccount = z.object({ platform_handle: z.string().min(1).max(100).nullable(), platform_channel_id: z.string().min(1).max(64).nullable() }).strict();
// The stream (and, for approve, the chip) an identity write was checked against; the writer checks it in the same transaction.
const identityExpectedStream = z.object({ stream_id: uuid, host_revision: hash, raw_name: identityText(100).optional() }).strict();

export const schemas = {
  review_capabilities: z.object({}).strict(),
  review_snapshot: z.object({ stream_id: uuid, raw_name: z.string().min(1).max(100).optional(),
    twitch:twitchTarget.optional() }).strict(),
  review_find_collaborators: z.object({stream_id:uuid,
    mode:z.enum(['cached','verify','search']).optional(),suspects:z.array(uuid).max(2).optional()}).strict(),
  review_twitch_live: z.object({ ...base, ...twitchTarget.shape,
    broadcaster_id:broadcastId, handle:z.string().regex(/^[A-Za-z0-9_]{1,25}$/),
    started_at:z.string().datetime({offset:true}), observed_at:z.string().datetime({offset:true}),
    expected_updated_at:z.string().datetime({offset:true}).nullable(),
    title:z.string().max(512).nullable(),
    thumbnail_url:z.string().max(2048).regex(/^https:\/\//).nullable() }).strict(),
  review_classification: z.object({ ...base, expected_revision: hash, value: classification }).strict(),
  review_collaborator: z.object({ ...base, raw_name: z.string().min(1).max(100),
    expected: link.nullable(), value: link }).strict(),
  review_event_membership: z.object({ ...base, expected: member.omit({stream_id:true}),
    event_id: uuid.nullable() }).strict(),
  review_external_identity: z.object({ action: z.enum(['create','approve','reject','update']), reason: text,
    platform: identityPlatform.optional(), raw_name: identityText(100).optional(), external_streamer_id: uuid.optional(),
    expected: identityProfile.optional(), value: identityProfile.optional(), expected_account: identityExpectedAccount.optional(), expected_stream: identityExpectedStream.optional() }).strict(),
  review_hide_stream: z.object({ ...base, hidden_reason: z.enum(['upstream_gone','duplicate_stream','not_a_stream','wrong_channel']) }).strict(),
  review_restore_stream: z.object({ stream_id: uuid, reason: text }).strict(),
  review_event_snapshot: z.object({ event_id: uuid }).strict(),
  review_event_metadata: z.object({ event_id: uuid, reason: text, expected_revision: hash,
    value: z.object({ description: eventDescription(400).nullable(), banner_hidden: z.boolean() }).strict() }).strict(),
  review_twitch_lookup: z.object({ login: z.string().regex(/^[A-Za-z0-9_]{1,25}$/).optional(), video_id: z.string().regex(/^[0-9]{1,32}$/).optional(),
    // Co-streams, flat and unbounded here to keep tools/list under 16 KiB: the provider checks the lengths (in code
    // points) and that exactly one mode is given.
    game: z.string().optional(), names: z.array(z.string()).max(6).optional(), language: z.enum(['ja', 'en']).optional() }).strict(),
  review_alert: z.object({ key: z.string().regex(/^[a-z0-9._-]{1,64}$/), severity: z.enum(['warning','error']), message: z.string().trim().min(1).max(500) }).strict(),
  // An upsert needs members and sources (refused before admission); a delete needs only the key.
  review_tournament_roster: z.object({ action: z.enum(['upsert','delete']), reason: text,
    tag: z.string().regex(/^[a-z0-9-]{1,32}$/), team: z.string().trim().min(1).max(80), tier: z.string().trim().max(24),
    aliases: z.array(z.string().trim().min(1).max(40)).max(8).optional(),
    members: z.array(z.object({ name: z.string().trim().min(1).max(60), role: z.string().trim().max(16) }).strict()).min(1).max(8).optional(),
    sources: z.array(z.string().max(300).regex(/^https:\/\/[^\s\/?#@:]*\.[^\s\/?#@:]+(?::\d{1,5})?(?:[\/?#]\S*)?$/).url()).min(1).max(5).optional() }).strict()
    .superRefine((v, ctx) => {
      if (v.action === 'upsert' && (!v.members || !v.sources)) ctx.addIssue({ code: 'custom', message: 'upsert needs members and sources' });
      // Duplicates as the writer and the instant reviewer compare them (NFKC, case, spacing), refused before admission.
      const unique = (xs: string[] = []) => new Set(xs.map(foldRosterText)).size === xs.length;
      if (!unique(v.members?.map(m => m.name)) || !unique(v.aliases) || !unique(v.sources)) ctx.addIssue({ code: 'custom', message: 'duplicate member, alias or source' });
    }),
  review_create_event: z.object({ reason: text, event: z.object({ id: uuid,
    slug: z.string().min(1).max(120), title: z.string().min(1).max(100),
    event_tag: z.string().min(1).max(100), starts_at: z.string().datetime({offset:true}).nullable(),
    ends_at: z.string().datetime({offset:true}).nullable() }).strict(),
    members: z.array(member).min(1).max(16) }).strict(),
};
export type ToolName = keyof typeof schemas;
export type Input<N extends ToolName> = z.infer<(typeof schemas)[N]>;

// Only these simple Zod types appear above. Keep advertised constraints and
// runtime validation together; unsupported schema types fail at startup.
function jsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  // Nullable as a type list (compact: tools/list must stay under 16 KiB); an enum lists null too.
  if (schema instanceof z.ZodNullable) {
    const inner = jsonSchema(schema.unwrap());
    if (typeof inner.type !== 'string') return { anyOf: [inner, {type:'null'}] };
    return { ...inner, type: [inner.type, 'null'], ...(Array.isArray(inner.enum) ? { enum: [...inner.enum, null] } : {}) };
  }
  if (schema instanceof z.ZodOptional) return jsonSchema(schema.unwrap());
  // A refinement is enforced when the input is parsed; the advertised shape is the inner object's.
  if (schema instanceof z.ZodEffects) return jsonSchema(schema.innerType());
  if (schema instanceof z.ZodObject) {
    const required = Object.entries(schema.shape).filter(([,value]) => !(value as z.ZodTypeAny).isOptional()).map(([key]) => key);
    // An empty required list means the same as none, so it is left out (tools/list must stay under 16 KiB).
    return { type:'object', additionalProperties:false,
      properties:Object.fromEntries(Object.entries(schema.shape).map(([key, value]) => [key, jsonSchema(value as z.ZodTypeAny)])),
      ...(required.length ? {required} : {}) };
  }
  if (schema instanceof z.ZodEnum) return {type:'string', enum:schema.options};
  if (schema instanceof z.ZodBoolean) return {type:'boolean'};
  if (schema instanceof z.ZodArray) return {type:'array', items:jsonSchema(schema.element), minItems:schema._def.minLength?.value, maxItems:schema._def.maxLength?.value};
  if (schema instanceof z.ZodString) {
    const out: Record<string, unknown> = {type:'string'};
    for (const check of schema._def.checks) {
      if (check.kind === 'min') out.minLength = check.value;
      if (check.kind === 'max') out.maxLength = check.value;
      if (check.kind === 'uuid') out.format = 'uuid';
      if (check.kind === 'datetime') out.format = 'date-time';
      if (check.kind === 'regex') out.pattern = check.regex.source;
      if (check.kind === 'url') out.format = 'uri';
    }
    return out;
  }
  throw new Error('Unsupported correction tool schema');
}

const descriptions: Record<ToolName, string> = {
  review_capabilities: 'Read actual writer role and permissions. No mutation. Native Supabase stays read-only.',
  review_snapshot: 'Read a small current snapshot with host/classification revisions: raw_name for one collaborator, or twitch with external_streamer_id and actual broadcast_id for a linked Twitch identity at its exact target revision. Preserve timestamp precision. Investigate evidence separately.',
  review_find_collaborators: 'Reverse collaborator evidence for one visible recent stream. cached (default): existing external titles/descriptions and same-time VSPO peers. verify hydrates candidate YouTube videos; search adds up to two member-name searches if the refreshed cache has no candidate. suspects: up to two approved external identity UUIDs, checked via recent uploads. Providers need operator enablement. Mentions never prove participation; inspect quoted evidence. No editorial writes. Quota is reserved first; reuse results, defer on denial.',
  review_twitch_live: 'Publish one freshly verified Twitch live destination for an approved linked collaborator (secondary Twitch identity included). Needs current broadcaster/login, actual broadcast ID, start and observation within 5 minutes, and review_snapshot revisions. Live playback needs no VOD. Reuses correct live pages; stale evidence or conflicts defer. Never ends streams, attaches archives, edits identities or curated metadata.',
  review_classification: 'Correct an existing classification from a reviewed snapshot. Requires an established game/topic mapping. Preserves audit history. Stale decisions defer without retry.',
  review_collaborator: 'Add or repair one verified non-host collaborator linked to an existing approved identity, keeping existing provenance. Reversible rejection needs independent fresh evidence and keeps both identity links; a backend refusal stays pending. Do not unlink or delete external chips.',
  review_event_membership: 'Attach, move or detach one verified event POV against its full membership snapshot. Does not rename or edit events.',
  review_external_identity: 'External (non-VSPO) identity. create: verified handle and/or channel id, stored approved; refuses duplicate_identity (any status), roster_identity, alias_conflict. approve/reject: pending only; >16 linked chips is impact_overflow. update: exact expected profile; platform immutable. Stale once expected_account (no secondary account) or expected_stream (chip not rejected) changed. Links are derived, never supplied.',
  review_hide_stream: 'Reversibly hide a scheduled or recently ended stream, for one hidden_reason, after an independent check. Needs host_revision; live is refused; 6 per UTC day.',
  review_restore_stream: 'Undo a reviewer hide (manual_unhide). Pipeline hides are never touched.',
  review_event_snapshot: 'Read an event metadata revision, banner flag and per-locale lengths (not the text).',
  review_event_metadata: 'Event description (per-locale plain text, no links or domains; 400 chars each) and banner_hidden, against review_event_snapshot revision.',
  review_twitch_lookup: 'Read-only Twitch lookup: login (user, live broadcast, last category), video_id, or game+names+language (live titles naming one). Bounded hourly.',
  review_alert: 'Alert the reviewer channel about an anomaly you cannot resolve (deduplicated by key for 6 h, no mentions, capped daily). No all-clear messages.',
  review_tournament_roster: 'Save or delete a tournament team roster from public sources; aliases are title abbreviations; upsert needs members and sources.',
  review_create_event: 'Atomically create a verified team event with 1–16 member snapshots. Team tag must end T1, T2, etc. No separate parent insert. Does not edit descriptions or banners.',
};
/** Every other tool writes; native composition refuses those unless writes are enabled. */
export const READ_ONLY_TOOLS: readonly ToolName[] = ['review_capabilities','review_snapshot','review_find_collaborators','review_twitch_lookup','review_event_snapshot'];
// MCP annotation defaults (readOnlyHint false, destructiveHint true, idempotentHint false, openWorldHint true) are
// left out, as are hints that do not apply: the same meaning in fewer bytes (tools/list must stay under 16 KiB).
const ANNOTATION_DEFAULTS: Record<string, boolean> = { readOnlyHint:false, destructiveHint:true, idempotentHint:false, openWorldHint:true };
export const toolDefinitions = Object.entries(schemas).map(([name, schema]) => ({name,
  description:descriptions[name as ToolName], inputSchema:jsonSchema(schema),
  annotations:Object.fromEntries(Object.entries({readOnlyHint:READ_ONLY_TOOLS.includes(name as ToolName),
    destructiveHint:!READ_ONLY_TOOLS.includes(name as ToolName),
    idempotentHint:name!=='review_alert', openWorldHint:['review_find_collaborators','review_twitch_lookup','review_alert'].includes(name)})
    // destructiveHint and idempotentHint only apply when readOnlyHint is false.
    .filter(([key, value]) => value !== ANNOTATION_DEFAULTS[key] && !(READ_ONLY_TOOLS.includes(name as ToolName) && (key === 'destructiveHint' || key === 'idempotentHint')))) as {readOnlyHint?:boolean;destructiveHint?:boolean;idempotentHint?:boolean;openWorldHint?:boolean}}));
