# 7. Inventory (as found on 2026-12-10)

Reference only. Counts are approximate and will have moved by the time you run the scripts.

## 7.1 Hostnames

| Host | Served by |
|---|---|
| `carissaprimary.co.za` (apex) | GitHub Pages from `carissa` repo (`CNAME` file) |
| `tracker.carissaprimary.co.za` | Cloudflare Pages project, built by `.github/workflows/deploy-site.yml` |
| `tracker.carissaprimary.co.za/api/*` | Cloudflare Worker `carissa-tracker-ai` |
| `admin@`, `info@`, `noreply@carissaprimary.co.za` | Cloudflare Email Sending and Routing |
| `carissaprimary.com` | Not referenced in code. Confirm ownership and purpose. |

## 7.2 Supabase, tables that move (`carissa_*`)

Assessment and learning: `carissa_assessments`, `carissa_assessment_grades`, `carissa_elearning_assessments`, `carissa_reading_assessments`, `carissa_interventions`, `carissa_learner_activity_results`, `carissa_resources`, `carissa_resource_assignments`, `carissa_lw_activities`, `carissa_lw_assignments`, `carissa_lw_barriers`, `carissa_lw_learners`, `carissa_lw_teachers`.

Teachers and admin: `carissa_teacher_registrations` (about 144 rows), `carissa_teachers`, `carissa_teacher_audit`, `carissa_audit_log`, `carissa_config`, `carissa_lesson_plans`, `carissa_spip_drafts`, `carissa_moderation_records`.

Learners and parents: `carissa_learner_guardians` (366), `carissa_learner_overrides` (43), `carissa_learner_payments` (223), `carissa_parent_notifications`.

Mail: `carissa_email_inbox`, `carissa_sent_emails`, `carissa_email_audit`.

SA-SAMS: `carissa_sasams_batches`, `carissa_sasams_criteria`, `carissa_sasams_marks`, `carissa_sasams_subjects`, view `carissa_sasams_capture_summary`.

Staff assessment: `carissa_staff_assessments`, `carissa_staff_assessment_admin`, `carissa_staff_assessment_codes`.

Not moved: `carissa_backup_guardians_20261207`, `carissa_backup_overrides_20261207` (safety copies), `carissa_rsvp_60th` (optional).

## 7.3 Supabase, everything else (stays behind)

Shop (Rapha Lumina): `products`, `orders`, `cart_items`, `favorites`, `internal_order_notes`, `order_status_history`, `profiles`, `refund_requests`, `stock_notifications`, `newsletter_subscribers`, `contact_submissions`, `checkout_debug`.
Memorial: `memorial_tributes`. Private study dashboard: `onti_*`. Witbank High: `wh_*`.
Functions: `carissa_*` move. Others (`decrement_stock`, `handle_new_user`, `has_role`, `log_order_status_change`, `notify_owner_of_contact_submission`, `subscribe_newsletter`, `update_updated_at_column`, `wh_*`) stay.
Edge Functions that stay: `create-payment`, `verify-payment`, `checkout*`, `Checkout`, `clever-processor`, `super-endpoint`, paystack functions, `send_email`, `send_newsletter_welcome`, `send_shipping_notification`, `send-contact-email`, `send-farewell-email`, `homepage_merch`, `webDesignEnquiry`, `farm-*`, `mark-wh-assessment`.

## 7.4 Storage

| Bucket | Public | Objects | Moves |
|---|---|---|---|
| `carissa-resources` | yes | 3 | yes |
| `spip-uploads` | no | 14 | yes |
| `email-attachments` | no | 1 | yes |
| `product-images`, `product-videos`, `tribute-photos` | yes | not Carissa | no |

## 7.5 Secrets register (fill in who holds each and where it is stored)

| Secret | Used by | Where it must live | Rotated on |
|---|---|---|---|
| Supabase service_role key | Worker, scripts | Cloudflare Worker secret `SUPABASE_SERVICE_ROLE_KEY`; password manager | |
| Supabase anon key | Browser code (public by design), one database function | In repo; `carissa_send_intervention_email()` | |
| Supabase DB password | Scripts only | Password manager | |
| `SESSION_SECRET` | Worker, signs teacher sessions | Worker secret | |
| `OPENAI_API_KEY` | Worker `/api/ai` | Worker secret | |
| `RESEND_API_KEY`, `ADMIN_EMAIL` | Edge Function `notify-intervention` | Supabase secrets | |
| `ANTHROPIC_API_KEY` | Edge Function `mark-staff-assessment` | Supabase secrets | |
| Cloudflare API token | GitHub Actions | GitHub secret `CLOUDFLARE_API_TOKEN` | |
| Cloudflare account ID | GitHub Actions | GitHub secret `CLOUDFLARE_ACCOUNT_ID` | |
| Registrar login | Domain | Password manager, two people know where | |

## 7.6 Hard-coded values in code that need a decision

| Value | File | Action |
|---|---|---|
| Supabase URL and anon key | `app.js`, `pins.html`, `teacher-register.html`, `staff-practical-assessment.html`, `cloudflare-ai-worker/src/index.js`, website `teacher.html` | `05-rewire-repos.sh` |
| `INBOX_FORWARD_TO` personal Gmail | `cloudflare-ai-worker/src/index.js` | `05-rewire-repos.sh` with `NEW_INBOX_FORWARD_TO` |
| `ADMIN_EMAIL` fallback | Edge Function `notify-intervention` | `04-deploy-edge-functions.sh` |
| Default teacher class per e-mail (`DEFAULT_CLASS_BY_EMAIL`), admin e-mails | `app.js` | Review by hand. They are staff addresses, not secrets, but they will be stale. |
| School contact details, letterhead, signatures | HTML, PNG and DOCX files | Content, not configuration. Leave. |

## 7.7 GitHub Actions

`deploy-site.yml` runs on pushes to `main` that touch site files: builds `site-dist` and runs `wrangler pages deploy`. Needs secrets `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`; optional variable `CLOUDFLARE_PAGES_PROJECT_NAME` (defaults to `carissa-tracker`).
`deploy-worker.yml` runs on pushes touching `cloudflare-ai-worker/**`: `npm ci` then `wrangler deploy`. Same two secrets.
The website repo has no workflow.
