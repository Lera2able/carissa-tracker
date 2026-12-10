# Carissa Primary: handover kit

**Start with [docs/08-new-ai-access.md](docs/08-new-ai-access.md) if you are the owner switching to a different AI or developer to administer the sites.** Ownership does not change, so you only need the briefing (`AGENTS.md` in the repo root) and safe, limited access.

The rest of this folder is the optional **ownership move** kit: it moves everything the school runs on from one owner to another, in a controlled way, with scripts and plain instructions.

| System | Today | After takeover |
|---|---|---|
| Website, `carissaprimary.co.za` | GitHub repo `Lera2able/carissa`, published by GitHub Pages | Same repo under the new owner's GitHub |
| Tracker app, `tracker.carissaprimary.co.za` | GitHub repo `Lera2able/carissa-tracker`, deployed to Cloudflare Pages by GitHub Actions | Same repo under the new owner, deploying to the new owner's Cloudflare |
| Tracker API (`/api/*`) | Cloudflare Worker `carissa-tracker-ai` | Same Worker in the new owner's Cloudflare |
| Database, files, e-mail trigger | Supabase project `vousucfboetqtppjywlg` | A new Supabase project owned by the school |
| DNS, e-mail sending and receiving | Cloudflare zone `carissaprimary.co.za` | New owner's Cloudflare account |

## Read this first

1. **The current Supabase project is shared.** Besides Carissa it holds Rapha Lumina shop tables, the memorial site, a private study dashboard, farm tools and the Witbank High assessment. This kit moves **only** the Carissa tables, files and functions into a **new** project. Nothing else is handed over. See [docs/01-decisions-and-risks.md](docs/01-decisions-and-risks.md).
2. **It contains children's and parents' personal information** (names, classes, parent phone numbers and e-mails, payments, reading results). Treat the `export/` folder as confidential and delete it when done.
3. **The domain.** The code uses `carissaprimary.co.za`. If the school also owns `carissaprimary.com`, it is not referenced anywhere in the code. Check it in the same sweep (docs/04, section 4.6).

## Order of work

Do the steps in this order. Each guide ends with a "done when" test.

| Step | What | Guide | Who |
|---|---|---|---|
| 1 | Accounts, tools, tokens, `config.env` | [docs/00-prerequisites.md](docs/00-prerequisites.md) | New owner |
| 2 | Choose the Cloudflare route, read the warnings | [docs/01-decisions-and-risks.md](docs/01-decisions-and-risks.md) | Both |
| 3 | New Supabase project: export, import, files, functions, verify | [docs/03-supabase.md](docs/03-supabase.md) | New owner (current owner supplies old keys) |
| 4 | Transfer the GitHub repos, set deploy secrets | [docs/02-github.md](docs/02-github.md), sections 2.2 and 2.3 | Both |
| 5 | Rewire both repos to the new Supabase (pull request, do not merge yet) | [docs/02-github.md](docs/02-github.md), section 2.4 | New owner |
| 6 | Cloudflare: Pages, Worker, secrets, DNS, e-mail | [docs/04-cloudflare.md](docs/04-cloudflare.md) | New owner |
| 7 | Dress rehearsal, cutover, rollback plan, sign-off | [docs/05-cutover-and-rollback.md](docs/05-cutover-and-rollback.md) | Both |
| 8 | Rotate keys, reset PINs, close the open doors | [docs/06-security-hardening.md](docs/06-security-hardening.md) | New owner |
| Ref | Every table, bucket, function, secret, hostname | [docs/07-inventory.md](docs/07-inventory.md) | |

Scripts live in [scripts/](scripts/). They are numbered in the order they run:

```
scripts/config.example.env          copy to config.env and fill in (never commit it)
scripts/01-export-supabase.sh       old project  -> export/        (read only)
scripts/02-import-supabase.sh       export/      -> new project
scripts/03-copy-storage.mjs         files: old project -> new project
scripts/04-deploy-edge-functions.sh the two Edge Functions + their secrets
scripts/05-rewire-repos.sh          repoints both repos at the new project
scripts/06a-cloudflare-export-dns.sh   saves the old DNS records
scripts/06-cloudflare-setup.sh      Pages project, Worker, secrets
scripts/07-github-secrets.sh        deploy credentials in the repo
scripts/08-transfer-github-repos.sh hands the two repos over (dry run by default)
scripts/09-verify.sh                row counts and live checks, old vs new
sql/storage-policies.sql            storage rules
sql/audit-anon-access.sql           shows what the public key can touch
```

The database and storage scripts were tested end to end against throw-away Postgres databases (schema, data, sequences, view, triggers, RLS policy, function rewriting, row-count comparison). They have not been run against the real Supabase and Cloudflare accounts, so the first run should be done in **dry-run or staging mode** as the guides describe.

## Rules of thumb

- The old system keeps running untouched until cutover. Nothing here deletes anything from it.
- Every secret goes into `scripts/config.env` (git-ignored) or a password manager. Never into chat, e-mail, or a commit.
- If a step fails, stop. Every script exits on the first error and can be run again on a fresh target.
