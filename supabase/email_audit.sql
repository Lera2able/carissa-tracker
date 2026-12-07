-- Email trail: one row for every email a teacher sends (or tries to send) from the
-- website. It is append-only from the site: teachers can delete their own Sent
-- folder copy, but this record stays. Only the Worker (service_role) can read or
-- write it, and only admins can see it through /api/email/log.

create table if not exists public.carissa_email_audit (
  id uuid primary key default gen_random_uuid(),
  sent_by_email text not null,
  sent_by_name text,
  to_addrs text[] not null default '{}',
  cc_addrs text[] not null default '{}',
  reply_to text,
  subject text not null default '',
  body_text text not null default '',
  attachment_names text[] not null default '{}',
  status text not null default 'sent',   -- sent | failed
  error text,
  ip text,
  created_at timestamptz not null default now()
);

create index if not exists carissa_email_audit_created_idx
  on public.carissa_email_audit (created_at desc);
create index if not exists carissa_email_audit_sender_idx
  on public.carissa_email_audit (sent_by_email, created_at desc);

alter table public.carissa_email_audit enable row level security;
revoke all on table public.carissa_email_audit from anon, authenticated;

grant usage on schema public to service_role;
grant select, insert on table public.carissa_email_audit to service_role;

notify pgrst, 'reload schema';
