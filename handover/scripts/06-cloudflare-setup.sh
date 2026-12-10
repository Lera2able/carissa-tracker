#!/usr/bin/env bash
# Builds the tracker on the NEW Cloudflare account: Pages project + Worker + secrets.
# Run this AFTER the repo has been rewired (05) and the new Supabase project is loaded (02, 03, 04).
# DNS and e-mail sending are done in the dashboard, see docs/04-cloudflare.md.
. "$(dirname "$0")/lib.sh"
need CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID NEW_REF NEW_SERVICE_ROLE_KEY PAGES_PROJECT WORKER_NAME TRACKER_HOST
have node; have npm; have curl
REPO="${1:-$KIT/..}"                      # the tracker clone, default: the repo this kit lives in
[ -f "$REPO/cloudflare-ai-worker/wrangler.toml" ] || die "Not the tracker repo: $REPO"
export CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID

say "Checking the token"
curl -fsS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" https://api.cloudflare.com/client/v4/user/tokens/verify >/dev/null && ok "token is valid" || die "token rejected"

W="npx --yes wrangler@latest"

say "Pages project: $PAGES_PROJECT"
$W pages project create "$PAGES_PROJECT" --production-branch main 2>&1 | tail -2 || true
( cd "$REPO" && node .github/scripts/prepare-pages-dist.mjs && $W pages deploy site-dist --project-name="$PAGES_PROJECT" --branch main )

say "Worker: $WORKER_NAME"
cd "$REPO/cloudflare-ai-worker"
npm ci --silent
if [ -z "${SESSION_SECRET:-}" ]; then SESSION_SECRET=$(head -c 48 /dev/urandom | base64 | tr -d '\n=+/' | head -c 48); ok "generated a fresh SESSION_SECRET"; fi
put() { [ -n "${2:-}" ] && printf '%s' "$2" | $W secret put "$1" --name "$WORKER_NAME" >/dev/null && ok "secret $1 set" || warn "secret $1 skipped (empty)"; }
$W deploy                                     # create the Worker first so secrets have somewhere to live
put SUPABASE_SERVICE_ROLE_KEY "$NEW_SERVICE_ROLE_KEY"
put SESSION_SECRET            "$SESSION_SECRET"
put OPENAI_API_KEY            "${OPENAI_API_KEY:-}"
$W deploy

say "Attach the custom domain to Pages"
curl -fsS -X POST -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "Content-Type: application/json" \
  "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/pages/projects/$PAGES_PROJECT/domains" \
  -d "{\"name\":\"$TRACKER_HOST\"}" | python3 -c 'import sys,json;d=json.load(sys.stdin);print("   ", "ok" if d.get("success") else d.get("errors"))'

cat <<MSG

Manual steps left (Cloudflare dashboard):
  1. DNS: $TRACKER_HOST must point at $PAGES_PROJECT.pages.dev (proxied CNAME). Pages adds this itself if the zone is in this account.
  2. Worker route: $TRACKER_HOST/api/* -> $WORKER_NAME. wrangler.toml already declares it, check Workers > $WORKER_NAME > Settings > Domains & Routes.
  3. Email Sending: onboard $DOMAIN under Email > Email Sending and add the SPF/DKIM records it shows. Without this the Worker cannot send mail.
  4. Email Routing: re-create the rules you exported in step 06a.
  5. GitHub: run 07-github-secrets.sh so future pushes deploy to this account.
MSG
