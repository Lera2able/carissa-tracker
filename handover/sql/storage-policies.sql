-- Storage buckets used by Carissa. Buckets themselves are created by 03-copy-storage.mjs.
-- These are the policies the live system has today. See docs/06-security-hardening.md:
-- anon_delete_carissa and anon_upload_carissa let anyone with the public anon key
-- write to the resources bucket. They are kept so nothing breaks on day one, then tightened.
drop policy if exists anon_read_carissa   on storage.objects;
drop policy if exists anon_upload_carissa on storage.objects;
drop policy if exists anon_delete_carissa on storage.objects;
create policy anon_read_carissa   on storage.objects for select to anon using      (bucket_id = 'carissa-resources');
create policy anon_upload_carissa on storage.objects for insert to anon with check (bucket_id = 'carissa-resources');
create policy anon_delete_carissa on storage.objects for delete to anon using      (bucket_id = 'carissa-resources');
-- spip-uploads and email-attachments are private and have NO anon policy on purpose:
-- only the Worker (service role key) reads and writes them.
