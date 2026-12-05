-- Sent email folder: one row per email a teacher sends from the website.
-- Attachment files are kept in the private Storage bucket "email-attachments"
-- (created by the Worker); the row only keeps their names and paths.

create table if not exists public.carissa_sent_emails (
  id uuid primary key default gen_random_uuid(),
  teacher_email text not null,
  teacher_name text,
  to_addrs text[] not null default '{}',
  cc_addrs text[] not null default '{}',
  subject text not null default '',
  body_text text not null default '',
  attachments jsonb not null default '[]'::jsonb,
  status text not null default 'sent',
  created_at timestamptz not null default now()
);

create index if not exists carissa_sent_emails_teacher_idx
  on public.carissa_sent_emails (teacher_email, created_at desc);

alter table public.carissa_sent_emails enable row level security;
revoke all on table public.carissa_sent_emails from anon, authenticated;

-- The Worker accesses this table with its server-only service_role key.
grant usage on schema public to service_role;
grant all on table public.carissa_sent_emails to service_role;

notify pgrst, 'reload schema';
