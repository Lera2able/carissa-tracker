#!/usr/bin/env bash
# Deploys the two Carissa Edge Functions to the NEW project and sets their secrets.
#   notify-intervention   called by a database trigger when a teacher refers a learner (sends an email)
#   mark-staff-assessment AI marking for the staff practical assessment
. "$(dirname "$0")/lib.sh"
need NEW_REF NEW_ACCESS_TOKEN NEW_SERVICE_ROLE_KEY
have supabase
SRC="$OUT/functions-src"
[ -d "$SRC/supabase/functions/notify-intervention" ] || die "No downloaded function source in $SRC. Run 01-export-supabase.sh with OLD_ACCESS_TOKEN set, or copy the code in by hand."
export SUPABASE_ACCESS_TOKEN="$NEW_ACCESS_TOKEN"
cd "$SRC"

# Remove the hard-coded personal address before deploying
if grep -q 'leratom2012@gmail.com' supabase/functions/notify-intervention/index.ts; then
  need ADMIN_EMAIL
  sed -i "s#leratom2012@gmail.com#${ADMIN_EMAIL}#g" supabase/functions/notify-intervention/index.ts
  ok "replaced the default ADMIN_EMAIL fallback"
fi

say "Deploying"
supabase functions deploy notify-intervention   --project-ref "$NEW_REF" --no-verify-jwt   # called by the database, no user JWT
supabase functions deploy mark-staff-assessment --project-ref "$NEW_REF"                    # verify_jwt stays on

say "Secrets"
ARGS=()
[ -n "${RESEND_API_KEY:-}" ]    && ARGS+=("RESEND_API_KEY=$RESEND_API_KEY")
[ -n "${ADMIN_EMAIL:-}" ]       && ARGS+=("ADMIN_EMAIL=$ADMIN_EMAIL")
[ -n "${ANTHROPIC_API_KEY:-}" ] && ARGS+=("ANTHROPIC_API_KEY=$ANTHROPIC_API_KEY")
[ ${#ARGS[@]} -gt 0 ] && supabase secrets set --project-ref "$NEW_REF" "${ARGS[@]}" || warn "No secrets in config.env. Set RESEND_API_KEY, ADMIN_EMAIL and ANTHROPIC_API_KEY by hand."
ok "Edge Functions deployed"
