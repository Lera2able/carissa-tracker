# 1. Decisions and risks

## Decision A: how does Cloudflare change hands?

| | **Route 1: add the new owner to the existing account** | **Route 2: build in a new account** |
|---|---|---|
| What happens | The current owner invites the new owner as *Super Administrator* of the existing Cloudflare account. Later the current owner removes themselves. | New owner creates their own account, moves the DNS zone, redeploys Pages and the Worker. |
| Downtime | None | Minutes to an hour while name servers change, if done carefully |
| Risk | Low. DNS, e-mail sending and routing stay as they are. | Medium. E-mail Sending must be onboarded again (new SPF and DKIM). |
| Billing | Stays on the old owner's card until changed | Clean, in the new owner's name |
| Recommended when | You want it done safely, quickly, and the old owner is cooperative | The old owner must leave completely, or the school wants its own billing from day one |

**Recommendation:** Route 1 first. It gives the new owner full control the same day. Do Route 2 later at leisure if a separate account is wanted. Docs/04 covers both.

## Decision B: what moves out of Supabase

The current Supabase project is shared with unrelated work. Do not transfer the whole project.

| Moves to the school | Stays with the current owner |
|---|---|
| All `carissa_*` tables (about 36 (35 tables and one view)) and the one view | `products`, `orders`, `cart_items`, `profiles`, `refund_requests` and the rest of the Rapha Lumina shop |
| Functions `carissa_*` | `memorial_tributes`, bucket `tribute-photos` |
| Buckets `carissa-resources`, `spip-uploads`, `email-attachments` | `onti_*` tables (a private family study dashboard) |
| Edge Functions `notify-intervention`, `mark-staff-assessment` | `wh_*` tables and `mark-wh-assessment` (Witbank High, a separate client site) |
| | Farm, Paystack, checkout and newsletter functions; buckets `product-images`, `product-videos` |
| | Auth users (both are the current owner's own accounts) |

Left out by default and easy to add: `carissa_rsvp_60th` (the principal's birthday RSVP site). Move it by emptying `EXCLUDE_TABLES` in `config.env`. The `carissa_backup_*` tables are one-off safety copies from the December 2026 class rollover and are not moved.

## Risks and how the kit handles them

| Risk | Handling |
|---|---|
| Personal information of minors leaves the old project | Exports go only to `handover/export/`, which is git-ignored. Delete it after sign-off. The school (not an individual) should be the *responsible party* under POPIA. Have the principal sign the handover note in docs/05. |
| Keys end up in a repo | `config.env` and `export/` are git-ignored. `05-rewire-repos.sh` only writes the **anon** key, which is meant to be public. The service-role key lives only in Cloudflare Worker secrets. |
| The public anon key is hard-coded in 5 places and inside a database function | `02-import-supabase.sh` rewrites the function. `05-rewire-repos.sh` rewrites the files. Both fail loudly if the old project reference survives. |
| Everything works but nobody can sign in | PINs and sessions use values stored in the database plus `SESSION_SECRET`. Importing the data keeps PINs. A new `SESSION_SECRET` signs everyone out once, which is intended. |
| E-mail from the school stops | Cloudflare Email Sending is per account and per domain. Route 2 needs it onboarded again before cutover. Test with a message to yourself first. |
| Inbound school mail stops | Email Routing rules and the *verified destination address* must be recreated in a new account. |
| The old owner's personal address is still wired in | `INBOX_FORWARD_TO` in the Worker and the `ADMIN_EMAIL` fallback in the Edge Function. The scripts replace both. |
| Domain is lost | Registrar access is separate from Cloudflare. Confirm who holds it **before** anything else (docs/04, section 6). |
| Old project is deleted too early | Keep it, read only and untouched, for at least 30 days after cutover. |

## Things the code does not do today (known gaps, not caused by the move)

The browser talks to Supabase directly with the public anon key, and several tables allow the anon role to read and write. In plain terms: someone who opens the site's developer tools can read the admin list and teacher PINs. This predates the takeover and is why docs/06 exists. The takeover is the right moment to fix it, because every key is being replaced anyway.
