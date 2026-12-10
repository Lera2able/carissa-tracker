# 2. GitHub: rewire, transfer, deploy credentials

Repos: `Lera2able/carissa-tracker` (tracker, Worker, SQL) and `Lera2able/carissa` (public website).
Both are public today. If they should stay public, remember that everything in them is world-readable; the scripts never put secrets in them.

## 2.1 Before transfer: find out how the website is published

The website repo has a `CNAME` file (`carissaprimary.co.za`) and no workflow, so it is published by **GitHub Pages from a branch**. Confirm in the current owner's repo: Settings > Pages. Write down: branch, folder, custom domain, "Enforce HTTPS". These settings are re-checked after transfer.

The repo also contains an old Flask app (`app.py`, `templates/`, `api/index.py`, `requirements.txt`, `database/school.db`) from an earlier Vercel attempt. It is **not** what serves the website. Leave it, or archive it later. `database/school.db` is a SQLite file: open it once and check whether it holds real user data before the repo changes hands.

## 2.2 Transfer the repositories

As the **current owner** (`gh auth login` as that user):

```bash
cd handover/scripts
# set GITHUB_NEW_OWNER in config.env first
./08-transfer-github-repos.sh          # dry run, shows what would happen
./08-transfer-github-repos.sh --yes    # sends the transfer request
```

GitHub e-mails the new owner. They must **accept within 24 hours**. If the target is an organisation, the current owner needs permission to create repos there.

GitHub keeps issues, pull requests, stars, history and redirects the old URLs. It does **not** reliably keep Actions secrets or the Pages custom domain verification, so redo them below.

## 2.3 After transfer, as the new owner

```bash
./07-github-secrets.sh        # CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, variable CLOUDFLARE_PAGES_PROJECT_NAME
```

Then in the browser:

1. **Website repo > Settings > Pages**: pick the same branch and folder, set the custom domain, tick *Enforce HTTPS* once the certificate is issued. Re-verify the domain if GitHub asks (Settings > Pages > "Add a domain"; a TXT record in DNS).
2. **Tracker repo > Actions**: both workflows (`Deploy Tracker Site`, `Deploy Cloudflare Worker`) should be enabled. Run `Deploy Tracker Site` manually once.
3. **Settings > Collaborators and teams**: add the people who maintain the code. Turn on branch protection for `main` (require a pull request, one approval).
4. Turn on **secret scanning and push protection** (Settings > Code security).

## 2.4 Rewire the code to the new Supabase project

Do this after Supabase is ready (docs/03). As the new owner, on fresh clones:

```bash
git clone https://github.com/<new-owner>/carissa-tracker.git
git clone https://github.com/<new-owner>/carissa.git
cd carissa-tracker/handover/scripts
./05-rewire-repos.sh ../../ ../../../carissa     # edits files, prints the diff, does not commit
cd ../.. && git checkout -b takeover/rewire && git add -A && git commit -m "Point at the new Supabase project" && git push -u origin takeover/rewire
```

Open a pull request, check the diff (only the project reference, the anon key, the inbox address and the cache-busting number should change), merge. Merging deploys the site and Worker through the workflows.

## 2.5 The other repositories

`Lera2able/carissa-rsvp-site.zip` (the principal's birthday RSVP page), `Lera2able/carissa-certificates` and the older `Rapha-Lumina/carissa` exist too. They were not part of this request. Decide separately whether they travel with the school.

**Done when:** the new owner sees both repos in their account, `Deploy Tracker Site` is green, and the website still loads on its custom domain.
