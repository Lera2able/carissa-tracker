-- Run this on the NEW project after import, and again after hardening.
-- Lists every table the public "anon" key (which is visible inside app.js) can touch, and how.
select p.tablename,
       string_agg(distinct p.cmd, ', ' order by p.cmd) as anon_can,
       bool_or(p.qual = 'true' or p.with_check = 'true') as wide_open
from pg_policies p
where p.schemaname = 'public'
  and ('anon' = any (p.roles) or 'public' = any (p.roles))
group by p.tablename
order by wide_open desc, p.tablename;

-- Tables with RLS switched off entirely (should return no rows)
select c.relname as rls_off
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity;
