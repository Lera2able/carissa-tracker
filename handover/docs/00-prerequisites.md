# 0. Prerequisites

## Accounts the new owner needs

| Account | Notes |
|---|---|
| GitHub | A user or an organisation. An organisation owned by the school is better than a personal account, because it survives staff changes. |
| Supabase | A new organisation and project. Choose the region closest to the school: South Africa (Cape Town) if the dropdown offers it, otherwise a European region. Free tier is enough to test. Pro is recommended once it is live, for daily backups. |
| Cloudflare | Own account, free plan is enough. Needs a payment method only for paid add-ons. |
| OpenAI | Only for the "TRAE assistant" in the admin panel. Optional. |
| Resend | Only for the "new intervention referral" e-mail. Optional but the referral e-mail stops without it. |
| Anthropic API | Only for AI marking of the staff practical assessment. Optional. |
| Domain registrar login | Whoever holds `carissaprimary.co.za` (and `.com` if it exists). Often the school secretary or the old web developer. See docs/04. |

## Tools on the machine that runs the scripts

Linux, macOS, or Windows with WSL.

```bash
# Debian/Ubuntu
sudo apt install -y postgresql-client curl git python3
# Node 20 or newer
node -v
# GitHub CLI
gh --version && gh auth login
# Supabase CLI (only for Edge Functions)
npm i -g supabase     # or: brew install supabase/tap/supabase
```

The Postgres client must be **version 15 or newer** (`pg_dump --version`), at least as new as the Supabase database.

## Keys and tokens to collect (current owner supplies the OLD ones)

| What | Where to get it |
|---|---|
| OLD database URL | Old project > **Connect** > *Session pooler* string. Needs the database password (reset it under Project Settings > Database if nobody has it). |
| OLD service_role key | Old project > Project Settings > **API Keys**. Secret. Never put it in a repo. |
| OLD access token | supabase.com > Account > **Access Tokens**. Only to download the two Edge Functions. |
| NEW database URL, service_role key, anon key, access token | Same places, on the new project. |
| Cloudflare API token | My Profile > API Tokens > Create Token. Permissions: Account *Workers Scripts: Edit*, *Cloudflare Pages: Edit*; Zone *Workers Routes: Edit*, *DNS: Edit*, *Zone: Read*. |
| Cloudflare account ID | Right-hand side of the dashboard home, or Workers & Pages overview. |

Then:

```bash
cd handover/scripts
cp config.example.env config.env
chmod 600 config.env
$EDITOR config.env
```

`config.env` is read as plain `KEY=VALUE` lines, so passwords with `&`, `$` or `!` are fine. It is git-ignored.

**Done when:** `psql "$OLD_DB_URL" -c 'select 1'` and `psql "$NEW_DB_URL" -c 'select 1'` both answer, and `gh auth status` shows the right account.
