-- Three gaps in what a client could do with files, and a place to count emails sent.

-- 1. A document's thumbnail has to live in the same project as the document. Nothing checked
--    thumb_path before, and the file rules treat "some document points at this path" as permission
--    to read it, so a client could add an upload whose "thumbnail" was a file the owner had hidden
--    from them (and get a download link for it), or one that wasn't theirs at all (which was then
--    deleted along with the upload). "not valid" leaves existing rows alone; new and changed rows
--    are checked.
alter table public.documents
  add constraint documents_thumb_matches_project check (
    thumb_path is null
    or (project_id is null and split_part(thumb_path, '/', 1) = 'library')
    or split_part(thumb_path, '/', 1) = project_id::text
  ) not valid;

--    And a client's own uploads keep their thumbnails in the uploads folder, where they belong.
drop policy "documents: upload" on public.documents;
create policy "documents: upload" on public.documents
  for insert to authenticated with check (
    public.is_owner() or (
      public.is_project_member(project_id)
      and uploaded_by = (select auth.uid())
      and kind in ('selection', 'photo', 'other')
      and split_part(storage_path, '/', 2) = 'uploads'
      and (thumb_path is null or (
        split_part(thumb_path, '/', 2) = 'uploads'
        and split_part(thumb_path, '/', 3) = 'thumbs'
        and split_part(thumb_path, '/', 4) <> ''
      ))
      and not show_on_website
      and (selection_id is null or exists (
        select 1 from public.selections s
        where s.id = selection_id and s.project_id = documents.project_id
          and s.status in ('requested', 'revision_requested')
      ))
    )
  );

-- 2. A client could ask for an upload link to a path that already holds a file (a selection
--    attachment that's since been approved, say) and replace what's in it. Upload links for
--    clients are now only for paths no document uses yet. It runs with the definer's rights so the
--    check also sees documents the owner has hidden from the client; who's asking is still decided
--    by is_owner() and is_project_member(), which go by the signed-in person.
create or replace function public.uploadable_files(paths text[])
returns setof text
language plpgsql stable security definer set search_path = '' as $$
begin
  if public.is_owner() then
    return query select p from unnest(paths) as p;
  else
    return query
      select p from unnest(paths) as p
      where public.is_project_member(public.path_project_id(p))
        and split_part(p, '/', 2) = 'uploads' and split_part(p, '/', 3) <> ''
        and not exists (select 1 from public.documents d where d.storage_path = p or d.thumb_path = p);
  end if;
end;
$$;

-- 3. A record of emails the server functions send, so they can refuse to send the same kind to the
--    same person (or about the same selection) over and over: the sign-in email could be requested
--    for someone else's address once a minute for ever, and "selection submitted" could be re-sent
--    to the office without limit. Only the server functions (service role) touch this table.
create table public.sent_emails (
  id          bigint generated always as identity primary key,
  kind        text not null,
  subject_id  uuid not null,
  sent_at     timestamptz not null default now()
);
create index sent_emails_recent on public.sent_emails (kind, subject_id, sent_at);
alter table public.sent_emails enable row level security;
revoke all on public.sent_emails from anon, authenticated;

-- 4. A client could delete a file they'd attached to a selection after it had been sent in, or even
--    approved, leaving the record of what was agreed without it. Their own attachments can be
--    removed only while the selection is still theirs to answer. (Deleting a whole selection, which
--    only the owner can do, still takes its attachments with it.)
drop policy "documents: delete own or owner" on public.documents;
create policy "documents: delete own or owner" on public.documents
  for delete to authenticated using (
    public.is_owner() or (
      uploaded_by = (select auth.uid())
      and (selection_id is null or exists (
        select 1 from public.selections s
        where s.id = selection_id and s.status in ('requested', 'revision_requested')
      ))
    )
  );
