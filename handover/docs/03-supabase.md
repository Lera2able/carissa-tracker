# 3. Supabase: new project, export, import, files, functions

Everything here is non-destructive for the old project (read only).

## 3.1 Create the new project (new owner)

1. supabase.com > New organisation (for example "Carissa Primary School") > New project. Name it `carissa-school`. Pick a strong database password and store it in a password manager.
2. Wait until it is healthy. Copy into `scripts/config.env`: project reference (`NEW_REF`), database URL (Connect > Session pooler), `service_role` key, `anon` key, and an access token.
3. Database > Extensions: enable **pg_net**, **pgcrypto**, **uuid-ossp**. (`pg_net` is what lets a database trigger call the Edge Function.)

Do not enable any "Auth" providers. The tracker uses its own teacher login through the Worker, not Supabase Auth.

## 3.2 Export from the old project

```bash
cd handover/scripts
./01-export-supabase.sh
```

What it does, in order: finds every `public.carissa_*` table or view (not `carissa_backup_*`, not anything in `EXCLUDE_TABLES`); runs `pg_dump` three times (schema, data, constraints/triggers/RLS); exports the `carissa_*` functions; records row counts; downloads the two Edge Functions if `OLD_ACCESS_TOKEN` is set.

Check `handover/export/tables.txt` against [07-inventory.md](07-inventory.md). You should see about 36 (35 tables and one view) names. If a table you expect is missing, add it to `EXTRA_TABLES`.

## 3.3 Import into the new project

```bash
./02-import-supabase.sh
```

It refuses to run if the new project already has `carissa_*` tables. It loads, each in a single transaction: schema, functions (with the old project URL and old anon key replaced by the new ones), data, constraints and triggers and RLS policies, then the storage policies. If any step fails, nothing from that step is applied. Fix the cause and re-run on a **fresh** project (Settings > General > Pause/Delete project, or create another).

## 3.4 Copy the files

```bash
node 03-copy-storage.mjs --dry-run     # lists what would be copied
node 03-copy-storage.mjs               # copies
```

Buckets copied: `carissa-resources` (public, learning resources), `spip-uploads` (private, teachers' SPIP uploads), `email-attachments` (private). Bucket settings (public/private, size limit, MIME types) are copied too. Paths are preserved, so database rows that refer to files keep working. No database rows hold the old project URL (checked: zero matches).

## 3.5 Edge Functions

```bash
./04-deploy-edge-functions.sh
```

| Function | Used by | JWT check | Secrets |
|---|---|---|---|
| `notify-intervention` | A database trigger on `carissa_interventions` sends a message here when a teacher refers a learner. | off (called from the database) | `RESEND_API_KEY`, `ADMIN_EMAIL` |
| `mark-staff-assessment` | Staff practical assessment page: AI marking. | on | `ANTHROPIC_API_KEY` (optional `ANTHROPIC_MODEL`) |

If the CLI download did not work, copy each function by hand: old project > Edge Functions > function > Code, then paste into `supabase/functions/<name>/index.ts` in a scratch folder and run `supabase functions deploy <name> --project-ref <NEW_REF>`.

`notify-intervention` falls back to the old owner's Gmail if `ADMIN_EMAIL` is unset. The script replaces that default before deploying. It also sends from `onboarding@resend.dev` (Resend's test sender), which only delivers to the Resend account owner. For real use, verify the school's domain in Resend and change the `from` address.

## 3.6 Verify

```bash
./09-verify.sh
```

Expect every table to show equal counts, and policies, triggers, functions and storage objects to match. Any `<-- DIFFERENT` line stops the process.

Then, manually in the new project:

1. Table Editor: open `carissa_teacher_registrations` and `carissa_learner_guardians`. Rows present, nothing odd.
2. Database > Functions: `carissa_send_intervention_email` shows the **new** project URL.
3. Storage: the three buckets exist and public/private flags match the old ones.
4. SQL editor: run `sql/audit-anon-access.sql`. Save the output. It is the "before hardening" picture (docs/06).

## 3.7 What does not come across

- **Auth users.** The two users in the old project are the current owner's own accounts. Not needed.
- **Backups and point-in-time recovery history.** Start fresh. Turn on daily backups in the new project (Database > Backups).
- **Database password, API keys, JWT secret.** All new. This is a feature.
- **Realtime.** No table is published to realtime.
- **pg_cron, Vault.** Not used.

**Done when:** `09-verify.sh` says "All checks passed", the three buckets are populated, both Edge Functions show *Active*.
