#!/usr/bin/env bash
# Transfers both repositories to the new owner. Run as the CURRENT owner (gh auth login as Lera2able).
# Dry run by default. Add --yes to actually do it.
. "$(dirname "$0")/lib.sh"
need GITHUB_OLD_OWNER GITHUB_NEW_OWNER TRACKER_REPO WEBSITE_REPO
have gh
GO=0; [ "${1:-}" = "--yes" ] && GO=1
for repo in "$TRACKER_REPO" "$WEBSITE_REPO"; do
  say "$GITHUB_OLD_OWNER/$repo  ->  $GITHUB_NEW_OWNER"
  gh repo view "$GITHUB_OLD_OWNER/$repo" --json name,visibility,isPrivate,defaultBranchRef --jq '"   visibility=\(.visibility) default=\(.defaultBranchRef.name)"'
  if [ $GO = 1 ]; then
    gh api -X POST "repos/$GITHUB_OLD_OWNER/$repo/transfer" -f new_owner="$GITHUB_NEW_OWNER" --jq '"   transfer requested: \(.html_url // .message)"'
  else
    echo "   (dry run) would request the transfer"
  fi
done
[ $GO = 1 ] && cat <<MSG

The new owner now gets an e-mail from GitHub. They must accept it within 1 day.
After it is accepted, as the new owner:
  - run 07-github-secrets.sh (secrets do not reliably follow a transfer)
  - Settings > Pages: confirm the website repo still publishes from its branch, and the custom domain ($DOMAIN) is verified
  - Settings > Collaborators: add anyone who still needs access
MSG
