# 5. Cutover and rollback

## 5.1 Master sequence

| Step | Action | Guide |
|---|---|---|
| 1 | Prerequisites, `config.env` filled in | 00 |
| 2 | Decisions: Cloudflare route, tables, recipients | 01 |
| 3 | New Supabase project, export, import, files, functions, verify | 03 |
| 4 | GitHub transfer (or fork, see 5.4) and deploy secrets | 02, sections 2.2 and 2.3 |
| 5 | Rewire both repos to the new Supabase project (pull request, do not merge yet) | 02, section 2.4 |
| 6 | Cloudflare: Pages, Worker, secrets, domain, mail | 04 |
| 7 | **Dress rehearsal** on a test address (5.2) | this file |
| 8 | **Cutover** (5.3) | this file |
| 9 | Watch for a week, then retire the old system | this file |
| 10 | Hardening | 06 |

## 5.2 Dress rehearsal (nothing live is touched)

Before merging the rewire pull request, deploy the tracker to the `*.pages.dev` address with the new keys and walk through:

- [ ] Teacher login with a real teacher account (PIN carried over from the old database)
- [ ] Admin login
- [ ] A learner logs in and opens an activity
- [ ] Reading results, e-learning results and resources list load, row counts look right
- [ ] Teacher dashboard: send an e-mail to yourself. Arrives, correct sender, reply-to works
- [ ] Upload a resource, download it, delete it
- [ ] Save a SPIP draft, reload it, download the Word file
- [ ] Refer a learner: the admin e-mail from `notify-intervention` arrives (needs `RESEND_API_KEY`)
- [ ] Send yourself an e-mail from outside to the school address. It appears in the tracker inbox and in the forwarding mailbox
- [ ] Staff practical assessment page loads (and marks, if the Anthropic key is set)
- [ ] `09-verify.sh` all green

## 5.3 Cutover (choose a quiet time: weekday after 17:00 or a weekend)

1. Announce a 30 minute maintenance window to teachers.
2. **Freeze the old system.** Ask teachers to stop entering marks. In the old project, take a final export: `./01-export-supabase.sh` again, then `./02-import-supabase.sh` into a **fresh** new project (or only re-import the data section into a truncated copy). This is how the data written since the rehearsal gets across. Re-run `03-copy-storage.mjs` (it is safe to repeat, existing files are overwritten with identical content) and `09-verify.sh`.
3. Merge the rewire pull request. GitHub Actions deploys the site and the Worker.
4. If using Route 2 for Cloudflare, switch name servers now (docs/04, 4.3d).
5. Smoke test the live address with the checklist in 5.2, shortened to: login, one save, one e-mail.
6. Tell teachers they are live. Ask everyone to hard refresh (Ctrl+Shift+R). `05-rewire-repos.sh` changed the `app.js` cache number so browsers should fetch the new file anyway.
7. Everyone is signed out once if `SESSION_SECRET` changed. Expected.

## 5.4 Alternative to transfer: fork and keep the originals

If the current owner wants to keep the original repositories: the new owner forks them (or `git clone --mirror` then push to new empty repos), and the current owner archives theirs afterwards. History is kept. You lose issue and PR history and the old URL redirects. Transfer (docs/02) is cleaner.

## 5.5 Rollback

Because the old project and old Cloudflare account are untouched, rollback is a revert, not a rebuild.

| If this breaks | Do this |
|---|---|
| Site loads but data is wrong or missing | Revert the rewire merge on GitHub (Revert button on the pull request). Actions redeploys the old wiring in about two minutes. |
| Worker errors after deploy | Cloudflare > Workers > `carissa-tracker-ai` > Deployments > roll back to the previous version. |
| DNS change went wrong (Route 2) | At the registrar, set the name servers back to the old pair. Old zone is still intact. |
| Mail not arriving | Re-point the Email Routing destination, or temporarily set the MX records back to what `dns-records.json` shows. |
| Data written to the new system after cutover but you must go back | Export it first (`01-export-supabase.sh` against the new project with `OLD_DB_URL` pointing at it), then diff. Do not just revert, or those entries are lost. |

## 5.6 After a week

- [ ] No errors in Worker logs (Workers > Logs) or Supabase logs for three days
- [ ] Teachers confirm marks, e-mail and files work
- [ ] Old Supabase project: **pause**, do not delete. Keep 30 days, then decide
- [ ] Old Cloudflare Worker and Pages project: disable the routes, keep the code
- [ ] Delete `handover/export/` and any copies of `config.env`
- [ ] Rotate every key that was ever on the old owner's laptop (docs/06)

## 5.7 Handover record (print and sign)

```
Systems handed over:  Website repo, tracker repo, Cloudflare, Supabase (Carissa data only)
Date:
From (name, role):
To (name, role):
Responsible party for learner data (POPIA), school principal:
Credentials delivered by (password manager share, not e-mail):
Old project retained until:
Signed:
```
