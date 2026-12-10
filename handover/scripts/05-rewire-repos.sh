#!/usr/bin/env bash
# Points the two code repositories at the NEW Supabase project and removes personal e-mail addresses.
# Works on local clones. It edits files and shows you the diff. It does NOT commit or push.
#   ./05-rewire-repos.sh /path/to/carissa-tracker /path/to/carissa
. "$(dirname "$0")/lib.sh"
need OLD_REF NEW_REF NEW_ANON_KEY
[ $# -ge 1 ] || die "Usage: $0 <tracker-clone> [<website-clone>]"
OLD_ANON=$(grep -rhoE 'eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}' "$1" --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=export 2>/dev/null | sort -u | head -1 || true)

for repo in "$@"; do
  [ -d "$repo/.git" ] || die "$repo is not a git clone"
  say "Rewiring $repo"
  mapfile -t files < <(grep -rlE "$OLD_REF${OLD_ANON:+|$OLD_ANON}" "$repo" --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=export --exclude-dir=handover 2>/dev/null || true)
  for f in "${files[@]}"; do
    sed -i "s#${OLD_REF}#${NEW_REF}#g" "$f"
    [ -n "$OLD_ANON" ] && sed -i "s#${OLD_ANON}#${NEW_ANON_KEY}#g" "$f"
    echo "   updated ${f#$repo/}"
  done
  if [ -n "${NEW_INBOX_FORWARD_TO:-}" ] && [ -f "$repo/cloudflare-ai-worker/src/index.js" ]; then
    sed -i -E "s#(const INBOX_FORWARD_TO = \")[^\"]+(\")#\1${NEW_INBOX_FORWARD_TO}\2#" "$repo/cloudflare-ai-worker/src/index.js"
    ok "INBOX_FORWARD_TO now ${NEW_INBOX_FORWARD_TO}"
  fi
  # cache-bust so browsers load the new app.js straight away
  if [ -f "$repo/index.html" ] && grep -q 'app.js?v=' "$repo/index.html"; then
    sed -i -E "s#app\.js\?v=[0-9a-z]+#app.js?v=takeover$(date +%Y%m%d)#" "$repo/index.html"
  fi
  (cd "$repo" && git --no-pager diff --stat | tail -15)
done
say "Check for leftovers"
for repo in "$@"; do
  grep -rIn --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=handover --exclude-dir=export -e "$OLD_REF" "$repo" && warn "old project reference still present in $repo" || ok "$repo is clean"
done
echo; echo "Review with 'git diff', commit and push. The Pages deploy picks the change up."
