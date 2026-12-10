# 4. Cloudflare: account, Pages, Worker, DNS, e-mail

## 4.1 What exists today

| Piece | Name | Notes |
|---|---|---|
| Zone | `carissaprimary.co.za` | DNS, proxying, certificates |
| Pages project | `carissa-tracker` (default; GitHub variable `CLOUDFLARE_PAGES_PROJECT_NAME` can change it) | Serves `tracker.carissaprimary.co.za` from the `site-dist` bundle |
| Worker | `carissa-tracker-ai` | Route `tracker.carissaprimary.co.za/api/*`. Handles login, e-mail sending, lesson plans, PDFs, AI and the inbound mailbox. |
| Email Sending | domain onboarded | Worker binding `EMAIL`, sends as `admin@` and `noreply@carissaprimary.co.za` |
| Email Routing | catch-all or rules to the Worker's `email()` handler | The Worker stores incoming mail in `carissa_email_inbox` and forwards a copy |

Worker secrets: `SUPABASE_SERVICE_ROLE_KEY`, `SESSION_SECRET`, `OPENAI_API_KEY`. Optional: `SUPABASE_URL`, `ALLOWED_ORIGIN`, `PDF_CREST_URL`, `LESSON_PLAN_EMAILS`.
There are no KV, R2, D1 or Durable Object bindings. `wrangler.toml` is the complete definition.

## 4.2 Route 1: add the new owner (fastest, zero downtime)

Current owner: dash.cloudflare.com > Manage Account > Members > **Invite**, role *Super Administrator*. The new owner accepts, then:

1. Enables two-factor authentication.
2. Creates their own API token (docs/00) **inside this account** and runs steps 4.4 and 4.5 here.
3. Updates billing (Billing > Payment info) if anything paid is attached.
4. Once everything is verified, the old owner removes themselves (Members > remove). Note: Cloudflare accounts cannot be renamed into someone else's, so the old owner's *email address* stays visible in the audit log. That is expected.

Skip to 4.4 if you take this route, but still do 4.5 (Worker secrets) with the **new** Supabase values.

## 4.3 Route 2: new account

Do these in order. Total change window is while name servers propagate.

**a) Save the old state** (old owner, or new owner with a read token):

```bash
export OLD_CLOUDFLARE_API_TOKEN=...   # read-only token on the old account
./06a-cloudflare-export-dns.sh        # writes export/dns-records.json and a BIND file
```

Also write down by hand (screenshots help): Email > Email Routing rules and destination addresses, Email Sending status, Rules (redirects), SSL/TLS mode (should be *Full* or *Full (strict)*), and any Access or Turnstile settings.

**b) New account:** Add a site > `carissaprimary.co.za` > Free. Cloudflare scans DNS. Import the BIND file (DNS > Records > Import) and compare against `dns-records.json`: every A, AAAA, CNAME, MX, TXT (SPF, DKIM, DMARC, verification) must be there. Do **not** change name servers yet.

**c) Build everything in the new account** (4.4, 4.5 below). Test using the `*.pages.dev` address and `wrangler dev` before touching DNS.

**d) Cut over DNS:** at the registrar, replace the name servers with the two Cloudflare gives for the new account. Lower the TTL a day before if you can. The old zone keeps answering until propagation finishes. Verify with `dig NS carissaprimary.co.za +short`.

**e) After the zone is Active in the new account:** Email > Email Sending > onboard the domain and add the SPF and DKIM records it lists; Email > Email Routing > enable, add the destination address and **verify it from the link in the mail**, then recreate the rules and point the catch-all at the Worker `carissa-tracker-ai`.

**f)** Delete the zone in the old account only after a week of clean operation.

## 4.4 Pages and Worker

Prerequisite: the repo has been rewired (docs/02, section 2.4) and the new Supabase is loaded (docs/03).

```bash
cd handover/scripts
./06-cloudflare-setup.sh        # uses CLOUDFLARE_* from config.env
```

It verifies the token, creates the Pages project and deploys the site bundle, deploys the Worker, sets `SUPABASE_SERVICE_ROLE_KEY`, `SESSION_SECRET` (random if you left it empty) and `OPENAI_API_KEY`, and attaches `tracker.carissaprimary.co.za` to Pages.

Then confirm in the dashboard:

- Workers & Pages > `carissa-tracker-ai` > Settings > Domains & Routes shows `tracker.carissaprimary.co.za/api/*`.
- Workers & Pages > `carissa-tracker` > Custom domains shows the tracker host as *Active*.
- Worker > Settings > Bindings shows `EMAIL` (Send Email).
- Edit `wrangler.toml` if the zone name differs from `carissaprimary.co.za`.

## 4.5 Mail

- **Sending:** the Worker sends through Cloudflare Email Sending. Domain onboarded, SPF and DKIM green. Test: in the tracker, Send Email to yourself.
- **Receiving:** Email Routing rule sends mail for the school address(es) to the **Worker** `carissa-tracker-ai`. The Worker then forwards to `INBOX_FORWARD_TO` (set by `05-rewire-repos.sh`). That address must be a **verified destination** in Email Routing.
- Sender addresses used in code: `admin@`, `info@`, `noreply@carissaprimary.co.za`. Make sure these exist as routing rules if replies are expected.

## 4.6 The domain itself, and the `.com` question

Cloudflare is DNS, not the registrar. Check who the registrar is for each name:

```bash
whois carissaprimary.co.za | grep -iE "registrar|registrant|expiry"
whois carissaprimary.com   | grep -iE "registrar|registrant|expiry"
```

- **.co.za** is managed through ZACR (co.za registry). Transfer between registrars or registrants uses the current registrar's portal and the domain's auth code. Keep the **registrant e-mail** in the school's control.
- **.com** is not referenced by any file in either repo. If the school owns it, it is probably a redirect or a spare. Decide: point it at the same site (a Cloudflare redirect rule) or let it lapse.
- Put the **expiry date** in the school's calendar. A lapsed domain takes the website, the tracker and all school e-mail down together.

## 4.7 Cloudflare checklist

- [ ] Two-factor on for every member
- [ ] API tokens scoped, not the Global API Key
- [ ] Zone Active, SSL mode Full (strict), Always Use HTTPS on
- [ ] Pages project deploys from GitHub Actions with the new token
- [ ] Worker has the three secrets
- [ ] Email Sending verified, Email Routing destination verified
- [ ] `carissaprimary.co.za` and `www`, `tracker` all answer over HTTPS

**Done when:** the tracker loads on its own address, login works against the new database, and a test e-mail sends and arrives.
