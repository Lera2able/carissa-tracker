#!/usr/bin/env bash
# Gives the repos' deploy workflows the NEW Cloudflare credentials. Run as the NEW repo owner (gh auth login).
. "$(dirname "$0")/lib.sh"
need CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID GITHUB_NEW_OWNER TRACKER_REPO PAGES_PROJECT
have gh
R="$GITHUB_NEW_OWNER/$TRACKER_REPO"
printf '%s' "$CLOUDFLARE_API_TOKEN"  | gh secret set CLOUDFLARE_API_TOKEN  -R "$R"
printf '%s' "$CLOUDFLARE_ACCOUNT_ID" | gh secret set CLOUDFLARE_ACCOUNT_ID -R "$R"
gh variable set CLOUDFLARE_PAGES_PROJECT_NAME -R "$R" --body "$PAGES_PROJECT"
ok "Secrets and variable set on $R"
gh secret list -R "$R"
echo "Trigger a test deploy: gh workflow run 'Deploy Tracker Site' -R $R   (or push any change)"
