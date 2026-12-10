# Carissa Primary School: guide for any AI or developer working on this repo

Read this first. Owner and decision maker: **Lerato Mogajane**, ICT Coordinator at Carissa Primary School, Witbank (eMalahleni). She stays the owner of every account. You are administering the system for her.

## How to talk to the owner
British English. Direct, scannable, no long em dashes. She is not a developer: say what changed and what she must do (merge, redeploy, tell teachers), not how the code works. Ask before anything destructive or hard to undo. Start with one sentence saying what you are about to do.

## What this is
| Piece | Where | Notes |
|---|---|---|
| Tracker app | this repo, deployed to Cloudflare Pages at `tracker.carissaprimary.co.za` | Static site. `index.html` loads `app.js`, a **compiled React bundle** (`React.createElement`, no build step in the repo). Edit `app.js` directly. |
| API | `cloudflare-ai-worker/src/index.js`, route `tracker.carissaprimary.co.za/api/*` | Login, e-mail, SPIP, lesson plans, PDFs, AI, inbox. Uses the Supabase **service-role** key. |
| Database and files | Supabase project `vousucfboetqtppjywlg` (shared with the owner's other businesses; only `carissa_*` tables belong here) | Browser uses the public anon key through `db.get/post/patch/del` in `app.js`. |
| Public website | repo `Lera2able/carissa`, GitHub Pages, `carissaprimary.co.za` | Mostly static HTML. Old Flask files in it are unused. |

Full inventory of tables, buckets, functions and secrets: `handover/docs/07-inventory.md`.

## How changes ship
1. Branch from `main`, change, test, commit, push, open a pull request. **The owner merges.** Do not push to `main`.
2. Merging deploys the site (`.github/workflows/deploy-site.yml`) and, if `cloudflare-ai-worker/**` changed, the Worker (`deploy-worker.yml`). If a Worker change does not take effect, ask the owner to redeploy it in Cloudflare.
3. **Bump the cache number** in `index.html` (`app.js?v=...`, `class-data.js?v=...`) whenever those files change, or browsers keep the old copy.
4. Commit trailers and PR footer follow the harness you run in. Keep PR descriptions plain: what changed, how it was tested, what the owner must do.
5. Database changes: use migrations (SQL files in `supabase/`, applied through the Supabase tool). Take a backup copy of any table before changing rows (`create table carissa_backup_<name>_<date> as select ...`, RLS on, no anon grants). Never run `delete`, `drop` or `truncate` on live data without the owner's explicit yes.

## Testing
No test suite in the repo. Verify with a headless browser (Playwright) serving the repo files and mocking `/api/*` and `/rest/v1/*`; React, ReactDOM and xlsx come from node_modules or CDN stubs. Check the page loads without console errors and exercise the feature. For SQL, test on a scratch Postgres first.

## Data you must treat as confidential
Learner names and classes, parent phone numbers and e-mails (`carissa_learner_guardians`), payments, reading and assessment results, SPIP uploads, teacher PINs. Never paste them into issues, PRs, logs or screenshots. Test with fake data.

## School calendar and state as of December 2026
- **2027 rollover is done** (PR #41): every class label moved up one grade (Grade 1.1 became 2.1 and so on), Grade 7 left, Grade R was merged and split into Grade 1.1 to 1.3. Learner names stay; learner logins and passwords changed. The full 2026 class lists are kept in `data-archive/class-data-2026.json`.
- Parent contacts (`carissa_learner_guardians`) and name corrections (`carissa_learner_overrides`) were remapped to 2027 classes on 2026-12-07. Grade 7 leavers' contacts sit under `Archive 2026 Grade 7.x`. Backups: `carissa_backup_guardians_20261207`, `carissa_backup_overrides_20261207`.
- Reading results are separated by year: 2026 is an archive (read only), 2027 Term 1 to 4 is live (PR #45).
- Send Email has reply-to, a signature block and an admin-only audit trail (`carissa_email_audit`). School e-mail addresses: `admin@`, `info@`, `noreply@carissaprimary.co.za`.
- SPIPs are filed by term and year folder.

## Open items (ask the owner before starting any)
1. **Teacher re-registration for 2027 (Option B):** clear old class links, disable logins, teachers re-register and tick their 2027 classes, owner approves, new PINs. Owner, Rosether Duma, Victoria Sibande and Rivaldo Mashinini are re-approved first. Planned for a Tuesday with a WhatsApp heads-up to staff.
2. **Security lockdown:** move teacher registration, login, approvals and the config table behind the Worker, remove anon write policies, reset all PINs. Plan: `handover/docs/06-security-hardening.md`. Run `handover/sql/audit-anon-access.sql` to see current exposure.
3. **Forgotten PIN:** build "Forgot my PIN" that e-mails the PIN to the registered address only. Do **not** show the PIN on screen.
4. A teacher's uploaded SPIP PDF could not be parsed, so Edit did not fill every block. Needs the original PDF.
5. The admin tab "Term 4 2026 Reports" no longer matches the 2027 rosters; the admin Email tab in the sub-tab list is a leftover.
6. Teacher Option: printable per-class learner login sheets; a saved folder for inbox attachments.

## Pitfalls
- Reading data is keyed in the app by class + name + term; the `year` column was added to separate years. Do not drop it.
- `class-data.js` is the roster source for the app. Names and numbers there must match learner logins.
- Supabase anon key and project reference are hard-coded in several files (listed in `handover/docs/07-inventory.md`, section 7.6).
- The Worker caps total e-mail attachments at 3.5 MB.
- Non-admin teachers send e-mail from `admin@carissaprimary.co.za` with their own name; the sender domain is fixed.
