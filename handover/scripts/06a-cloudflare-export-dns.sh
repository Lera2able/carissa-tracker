#!/usr/bin/env bash
# Run against the OLD Cloudflare account. Saves every DNS record so nothing is lost when the zone moves.
# Needs an API token with Zone:Read and DNS:Read on the old account (OLD_CLOUDFLARE_API_TOKEN).
. "$(dirname "$0")/lib.sh"
need OLD_CLOUDFLARE_API_TOKEN DOMAIN
have curl; have python3
api() { curl -fsS -H "Authorization: Bearer $OLD_CLOUDFLARE_API_TOKEN" -H "Content-Type: application/json" "$@"; }
ZONE=$(api "https://api.cloudflare.com/client/v4/zones?name=$DOMAIN" | python3 -c 'import sys,json;r=json.load(sys.stdin)["result"];print(r[0]["id"] if r else "")')
[ -n "$ZONE" ] || die "Zone $DOMAIN not found in the old account"
api "https://api.cloudflare.com/client/v4/zones/$ZONE/dns_records?per_page=1000" > "$OUT/dns-records.json"
api "https://api.cloudflare.com/client/v4/zones/$ZONE/dns_records/export" > "$OUT/dns-records.bind.txt"
python3 - "$OUT/dns-records.json" <<'PY'
import json,sys
for r in json.load(open(sys.argv[1]))["result"]:
    print(f'{r["type"]:6} {r["name"]:45} {str(r["content"])[:60]:60} proxied={r.get("proxied")}')
PY
ok "Saved $OUT/dns-records.json and dns-records.bind.txt"
echo "Also note by hand: Email Routing rules, Email Sending (DKIM/SPF) status, Page Rules/Redirects, Turnstile, Access policies."
