-- Pre & post moderation records: one row per teacher email; the saved forms
-- live in data->'moderation_records'. Run once in Supabase -> SQL Editor.

create table if not exists public.carissa_moderation_records (
  id uuid primary key default gen_random_uuid(),
  teacher_email text not null unique,
  teacher_name text,
  data jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists carissa_moderation_records_updated_idx
  on public.carissa_moderation_records (updated_at desc);

alter table public.carissa_moderation_records enable row level security;
revoke all on table public.carissa_moderation_records from anon, authenticated;

-- The Worker accesses this table with its server-only service_role key.
grant usage on schema public to service_role;
grant all on table public.carissa_moderation_records to service_role;

notify pgrst, 'reload schema';
