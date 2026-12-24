-- Importing whole folders of photos (portal: Projects -> Import photos).
--
-- taken_at:   when the photo was taken, read from the photo itself, so an old job's photos sort by
--             the day they were shot rather than the day they were imported. Empty for ordinary
--             uploads, which sort by the day they were added, as before.
-- source_key: the original file's name and size. Importing the same folder a second time (or
--             carrying on after an interruption) skips anything whose key is already in the project.
alter table public.documents
  add column taken_at timestamptz,
  add column source_key text;

create index documents_project_source_key on public.documents (project_id, source_key) where source_key is not null;
