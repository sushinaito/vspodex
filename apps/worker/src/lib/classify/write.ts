import {labelAppearsVerbatim,resolveTopicSlug,sql,streamClassification,streamCollaborator} from '@tsukimi/db';
import type {WorkerDb} from '../db';
import type {CandidateRow} from './candidates';
import type {Classification} from '../llm-classify-stream';
import type {CollaboratorMatchDb} from '../collaborator-match-store';
import {verifyCollaboratorMatch} from '../link-collaborators';
import {hasApprovedPairPrecedent,hasTextualSupport,isHostOwnHandle,shouldDropCollaboratorName} from '../collaborator-filters';
import {tryGroupStreamByHashtag,tryGroupStreamByBracketLabel,tryAttachStreamByEventName,tryAttachStreamToExistingEvent} from '../group-events';

const AUTO_APPROVE_LLM_CONFIDENCE=0.8;
const AUTO_APPROVE_MATCH_SCORE=0.45;
export interface ClassificationWriteInput {candidate:CandidateRow;classification:Classification;usedModel:string;hostHandles:ReadonlySet<string>}
export interface ClassificationWriteResult {collaboratorsLinked:number;collaboratorsPending:number;externalCollaboratorsLinked:number;eventsCreated:number;eventsJoined:number;externalIds:string[]}
export interface ClassificationCollaboratorRow {streamId:string;rawName:string;matchedChannelId:string|null;externalStreamerId:string|null;matchScore:number|null;confidence:number;reviewStatus:'approved'|'pending';source:'llm'}
export interface NativeClassificationWriter {readonly classificationStorage:'d1';write(input:ClassificationWriteInput):Promise<ClassificationWriteResult>}
const empty=():ClassificationWriteResult=>({collaboratorsLinked:0,collaboratorsPending:0,externalCollaboratorsLinked:0,eventsCreated:0,eventsJoined:0,externalIds:[]});

/** Shared policy; storage supplies current name matches and approved pair rows.
 * No mutation or external request occurs while preparing these decisions. */
export async function planClassificationCollaborators(input:ClassificationWriteInput,matcher:CollaboratorMatchDb,approvedPairNames:(id:string)=>Promise<string[]>):Promise<{rows:ClassificationCollaboratorRow[];result:ClassificationWriteResult}> {
  const {candidate:c,classification,hostHandles}=input;
  const haystack=`${c.title}\n${c.description??''}`;
  const result=empty(),rows:ClassificationCollaboratorRow[]=[],externalIds=result.externalIds;
        const seenResolved = new Set<string>();

        for (const collab of classification.collaborators) {
          // Drop known-noise names before any DB work. Stopwords +
          // VSpoEN credit-block handles; see collaborator-filters.ts.
          if (shouldDropCollaboratorName(collab.rawName)) continue;
          // Drop the host's own platform handle if it gets extracted as a
          // collaborator.
          if (isHostOwnHandle(collab.rawName, hostHandles)) continue;

          const match = await verifyCollaboratorMatch(
            matcher,
            collab.rawName,
            collab.suggestedChannelId,
            // Host-channel exclusion: the LLM occasionally extracts a
            // mis-spelled host name ("Asume Sena" instead of "Asumi Sena")
            // as a collaborator. Without this guard, the trigram fallback
            // happily matches it back to the host's own row and stamps it
            // approved. Forwarding `c.channelId` lets the verifier strike
            // the host before it can win the lookup.
            c.channelId,
          );

          // Dedupe by resolved entity. Two raw_names that map to the same
          // channel or external_streamer collapse into one stream_collaborator
          // row — the first-seen raw_name wins. Without this, "kohaku_uru"
          // and "狐白うる" both get rows pointing at the same Kohaku Uru
          // external_streamer, doubling the chip-strip display.
          if (match) {
            const key =
              match.kind === 'roster'
                ? `roster:${match.channelId}`
                : `external:${match.externalStreamerId}`;
            if (seenResolved.has(key)) continue;
            seenResolved.add(key);
          }
          let autoApprove =
            !!match &&
            collab.confidence >= AUTO_APPROVE_LLM_CONFIDENCE &&
            match.score >= AUTO_APPROVE_MATCH_SCORE;
          // A kana/kanji rawName must actually occur in the title+description
          // to auto-approve. The model sometimes satisfies the "re-spell using
          // a listed alias form" rule by reaching for the WRONG entry's form,
          // emitting a JP name that is nowhere in the source text — "べに"
          // came back as "うるか", matched CR uruka's alias at 1.0, and
          // auto-approved while 八雲べに was lost. Romaji is exempt (the
          // legitimate JP→romaji rendering is ~41% of approved collabs).
          // Unsupported names still get a row, just `pending`: the model also
          // sees the thumbnail, so it is occasionally right off-text.
          if (autoApprove && !hasTextualSupport(collab.rawName, haystack)) {
            autoApprove = false;
          }
          // External-lane matches additionally need a pair precedent: the
          // same (normalized raw_name -> same external row) approved by an
          // admin at least once before. External aliases are free-form text
          // with no curation trail; a single wrong alias ("とおこ" stored on
          // 戌亥とこ, whose kana is とこ) otherwise scores 1.0 and silently
          // auto-approves a different person's name forever. First sighting
          // of a pairing always lands pending; after one human approval the
          // recurring legit externals keep auto-flowing.
          if (autoApprove && match && match.kind === 'external') {
            const priorApproved = await approvedPairNames(match.externalStreamerId);
            autoApprove = hasApprovedPairPrecedent(
              priorApproved,
              collab.rawName,
            );
          }
          const reviewStatus = autoApprove ? 'approved' : 'pending';

          // Mutually-exclusive: the schema's check constraint blocks setting
          // both matched_channel_id and external_streamer_id, and the
          // verifier returns exactly one lane in its discriminated union.
          const matchedChannelId = match?.kind === 'roster' ? match.channelId : null;
          const externalStreamerId = match?.kind === 'external' ? match.externalStreamerId : null;

          rows.push({streamId:c.id,rawName:collab.rawName,matchedChannelId,externalStreamerId,
            matchScore:match?.score??null,confidence:collab.confidence,reviewStatus,source:'llm'});

          if (reviewStatus === 'approved') {
            // Bucket roster vs external-streamer auto-links separately —
            // the tick log already tracks external linkage via the URL pass
            // earlier in the function; the LLM-extracted-name lane uses
            // this counter so both routes are observable.
            if (match?.kind === 'external') {
              result.externalCollaboratorsLinked += 1;
            } else {
              result.collaboratorsLinked += 1;
            }
          } else {
            result.collaboratorsPending += 1;
          }

          // Trigger temp-watch-page spawn for LLM-linked externals too.
          // The URL extractor pass above only fires the fetch when an
          // external_streamer is born from a URL/handle match in the
          // description. But the LLM-name → existing-external_streamer
          // trigram fallback (link-collaborators.ts:148) routinely links
          // bare-name mentions like "緋月ゆい" to an already-approved
          // external_streamer, and without this push the partner's
          // current-stream POV never gets fetched, so the chip on the
          // host watch page renders without a LIVE/SOON/VOD badge and
          // falls back to an off-site channel_url link.
          //
          // Safe to push regardless of the row's reviewStatus — the
          // verifier already gates external matches on
          // external_streamer.review_status='approved', so by reaching
          // this point the external_streamer is approved by construction.
          // fetchAndUpsertExternalStream itself short-circuits on stale-
          // already-fresh state, so a duplicate push from the URL pass
          // (rare — would need both a URL AND a bare-name mention of the
          // same talent in one stream) just hits the idempotency check.
          //
          // Buffered into a separate list (not the URL-pass `approvedExternalIds`)
          // because that list has already been fired off above the LLM call.
          // Fire-and-forget happens AFTER this transaction commits — see
          // the loop right below the transaction block.
          if (match?.kind === 'external') {
            externalIds.push(match.externalStreamerId);
          }
        }

  return {rows,result};
}

/** The real classifier tick uses this boundary. Counters and external fetch
 * candidates become visible only after the entire storage commit succeeds. */
export async function writeStreamClassification(dbi:WorkerDb|NativeClassificationWriter,input:ClassificationWriteInput):Promise<ClassificationWriteResult> {
  if ('classificationStorage' in dbi && dbi.classificationStorage==='d1') return dbi.write(input);
  const postgres=dbi as WorkerDb;
  const {candidate:c,classification}=input;
  return postgres.transaction(async (tx:WorkerDb)=>{
    await tx.insert(streamClassification).values({streamId:c.id,streamType:classification.streamType,
      gameCanonical:classification.game.canonicalName,resolvedTopicSlug:resolveTopicSlug(classification.game.canonicalName),
      confidence:classification.overallConfidence,model:input.usedModel,rawJson:classification})
      .onConflictDoNothing({target:streamClassification.streamId});
    const plan=await planClassificationCollaborators(input,tx,async externalId=>{
      const rows=await tx.execute(sql`SELECT raw_name FROM stream_collaborator
        WHERE external_streamer_id=${externalId}::uuid AND review_status='approved' LIMIT 50`) as Array<{raw_name:string}>;
      return rows.map(row=>row.raw_name);
    });
    for(const row of plan.rows) await tx.insert(streamCollaborator).values(row)
      .onConflictDoNothing({target:[streamCollaborator.streamId,streamCollaborator.rawName]});
    const result=plan.result;
        const groupingRow = {
          id: c.id,
          channelId: c.channelId,
          title: c.title,
          scheduledStartAt: c.scheduledStartAt,
          actualStartAt: c.actualStartAt,
          actualEndAt: c.actualEndAt,
          status: c.status,
          createdAt: c.createdAt,
        };
        let grouped = await tryGroupStreamByHashtag(tx, groupingRow);
        // 1b. Bracket label — organized events written as 【VCR RUST】 etc.
        //     rather than a #hashtag. Keyed on the label with the game
        //     stripped (this stream's classified game), so a bare 【Rust】
        //     game tag can't anchor. Large by nature → co-participation, not
        //     a collab team (web treats them accordingly).
        if (!grouped) {
          grouped = await tryGroupStreamByBracketLabel(
            tx,
            groupingRow,
            classification.game.canonicalName,
          );
        }
        // 1c. LLM eventName (attach-only) — join a straggler that names the
        //     event in prose but wrote no #hashtag / 【bracket】 label, to an
        //     event a deterministic anchor already established. Gated: not a
        //     watchalong, and the label must appear verbatim in the text
        //     (hallucination filter). Never creates an event.
        if (
          !grouped &&
          classification.eventName &&
          classification.streamType !== 'watchalong' &&
          labelAppearsVerbatim(classification.eventName, c.title, c.description)
        ) {
          grouped = await tryAttachStreamByEventName(
            tx,
            groupingRow,
            classification.eventName,
            classification.game.canonicalName,
          );
        }
        if (!grouped) {
          grouped = await tryAttachStreamToExistingEvent(tx, c.id);
        }
        if (grouped) {
          if (grouped.created) result.eventsCreated += 1;
          else result.eventsJoined += 1;
        }
    return result;
  });
}
