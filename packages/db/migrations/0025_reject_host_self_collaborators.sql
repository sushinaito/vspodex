-- Data cleanup: reject `stream_collaborator` rows where the LLM matched
-- the host's own channel as a collaborator on the host's own stream.
--
-- Root cause: the trigram verifier in
-- apps/worker/src/lib/link-collaborators.ts didn't exclude the host
-- channel, so a mis-spelled / partial extraction of the host's name (e.g.
-- "Asume Sena" instead of "Asumi Sena") trigram-matched back to the
-- host's own channel row and got stamped approved. The forward fix
-- (commit alongside this migration) adds `AND c.id <> hostChannelId` to
-- the SQL lookups in verifyCollaboratorMatch. This row-level cleanup
-- handles what's already polluting prod.
--
-- Idempotent: re-runs are no-ops because the predicate filters out
-- already-rejected rows.

UPDATE stream_collaborator sc
SET review_status = 'rejected'
FROM stream s
WHERE sc.stream_id = s.id
  AND sc.matched_channel_id = s.channel_id
  AND sc.review_status <> 'rejected';
