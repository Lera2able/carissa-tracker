# 6. Security hardening (do this once the takeover is stable)

A takeover is the best time to fix this. Every key is being replaced anyway, and the new owner should not inherit the old problems.

## 6.1 What is wrong today, in plain language

The tracker website talks to the database **directly from the browser** using a key that is visible to anyone who views the page's source. That is normal for Supabase, as long as the database rules (RLS policies) are strict. At present some are not:

- These tables have rules that let the public key **read and write** them: teacher registrations (including PINs), the configuration table (including the admin list), reading results, e-learning results, resources and assignments, interventions, learner name corrections, the teacher audit log, and the teacher roster. Run `sql/audit-anon-access.sql` for the exact, current list.
- The storage bucket `carissa-resources` allows anonymous upload and delete.
- Parent contacts, payments, SPIPs, e-mail, marks and staff assessments are already protected: RLS is on with no public rule, so only the Worker (service key) can touch them.

Why it matters: a curious learner, or anyone, could read a teacher's PIN and sign in as them, edit marks, or change who is an admin.

## 6.2 Do immediately after cutover (hours)

1. **Rotate every secret that touched the old owner.** Supabase: new project already has new keys. Cloudflare: new API token, delete the old one. GitHub: new Actions secrets. OpenAI, Resend, Anthropic: create new keys, revoke the old.
2. **Reset all teacher PINs and force re-login.** New `SESSION_SECRET` (done by script 06) signs everyone out. Then, in SQL, set a fresh random PIN per teacher and send each one privately:
   ```sql
   -- run in the NEW project; review the count first.
   -- Plain random() is acceptable for a short-lived PIN that you hand out once, but prefer longer passwords if you move login fully into the Worker.
   select count(*) from carissa_teacher_registrations where login_enabled;
   update carissa_teacher_registrations
      set pin = (10000 + floor(random()*90000))::int::text, updated_at = now()   -- same 5 digit format the app issues
    where login_enabled;
   ```
   Hand out the new PINs by a private channel. Do not paste them into group chats.
3. **Replace the admin list.** In `carissa_config` the row with key `admin_pin` holds the list of admin e-mail addresses (`shared_admin_teachers`). Edit it so only the new owner and the principal are listed. Remove the previous owner unless they should stay on.
4. **Remove personal addresses from code:** `INBOX_FORWARD_TO` (Worker), `ADMIN_EMAIL` (Edge Function). The scripts do this if `NEW_INBOX_FORWARD_TO` and `ADMIN_EMAIL` are set. Search for other personal addresses: `grep -rn "@gmail.com" --include=*.js --include=*.html .`
5. Turn on **two-factor authentication** on GitHub, Cloudflare, Supabase, the registrar and the school mailbox.

## 6.3 Do within two weeks

Goal: the browser stops writing to sensitive tables directly. All writes go through the Worker, which checks who is asking.

| Table group | Today | Target |
|---|---|---|
| `carissa_teacher_registrations`, `carissa_config` | anon read/write | RLS on, **no** anon policy. Registration, login, approvals and admin-list reads move into Worker endpoints that use the service key. |
| `carissa_reading_assessments`, `carissa_elearning_assessments`, `carissa_assessments*` | anon read/write | Writes through the Worker after checking the teacher session. Reads limited to the teacher's own classes. |
| `carissa_resources`, `carissa_resource_assignments`, bucket `carissa-resources` | anon read/write, anon upload/delete | Public **read** only. Uploads and deletes through the Worker. |
| `carissa_interventions`, `carissa_lw_*`, `carissa_teachers`, `carissa_teacher_audit`, `carissa_learner_overrides` | anon/public | Same pattern as above. |

Worker already has a pattern for this: login (`/api/auth/teacher/login`), e-mail, SPIP, parent contacts and payments are already server side. Follow it for the groups above, one group per pull request. After each, run `sql/audit-anon-access.sql` and watch the "anon can" column shrink.

Do the groups in this order, easiest and most sensitive first: registrations and config, then resources, then marks.

## 6.4 Ongoing

- [ ] Supabase: turn on daily backups, and download a monthly dump with `01-export-supabase.sh`
- [ ] GitHub: branch protection on `main`, Dependabot on `cloudflare-ai-worker/package.json`
- [ ] Cloudflare: alert on Worker error rate; keep an eye on Email Sending reputation
- [ ] Review who has access every term: GitHub members, Cloudflare members, Supabase organisation members, admin list
- [ ] Keep a written inventory of secrets and where each lives (docs/07, section 7.5)
- [ ] POPIA: keep a short record of what learner and parent data is held, why, and who can see it

## 6.5 If a key leaks

Rotate it, then check logs. Supabase: Project Settings > API Keys > roll the key, update the Worker secret, redeploy. GitHub: delete the secret, revoke the token at its source. Treat the **service-role key** as the master key, because it bypasses every rule.
