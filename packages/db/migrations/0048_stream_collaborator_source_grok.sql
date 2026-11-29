-- Admit 'manual:grok-review' into stream_collaborator_source_check.
--
-- The grok-second-pass reviewer (Cursor Automation, least-privilege role) may
-- INSERT collaborator rows as sibling-POV copies (owner decision 2026-08-31)
-- and signs them source='manual:grok-review' so the audit loop can tell them
-- from the worker's llm/regex/reverse_mention lanes. Its first write run
-- correctly refused to fake 'llm' when this CHECK rejected the value.
--
-- Already applied to prod (2026-08-31, out of band — the migration journal is
-- behind; this file keeps from-migrations local DBs in sync). Keeps the
-- NULL-permissive shape: 0047 (SET NOT NULL) is authored but deliberately not
-- yet applied — see its gating note.

ALTER TABLE stream_collaborator
  DROP CONSTRAINT stream_collaborator_source_check;
ALTER TABLE stream_collaborator
  ADD CONSTRAINT stream_collaborator_source_check
  CHECK (source IS NULL OR source IN ('llm', 'regex', 'reverse_mention', 'manual:grok-review'));
