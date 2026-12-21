-- Preserve all existing states while allowing an explicit external wait.
ALTER TABLE "chief_threads"
  DROP CONSTRAINT "chief_threads_state",
  ADD CONSTRAINT "chief_threads_state" CHECK ("state" in ('working', 'waiting', 'needs_you', 'done'));
