#!/usr/bin/env bash
# Compares old and new projects, then smoke-tests the live endpoints.
. "$(dirname "$0")/lib.sh"
need OLD_DB_URL NEW_DB_URL
have psql; have curl
fail=0
SKIP_RSVP=""; grep -qx 'carissa_rsvp_60th' "$OUT/tables.txt" || SKIP_RSVP="and p.proname not like 'carissa\\_rsvp\\_%'"
say "Row counts (old vs new)"
printf '%-42s %8s %8s\n' table old new
while read -r t; do
  o=$(psql "$OLD_DB_URL" -At -c "select count(*) from public.\"$t\"")
  n=$(psql "$NEW_DB_URL" -At -c "select count(*) from public.\"$t\"" 2>/dev/null || echo MISSING)
  flag=""; [ "$o" != "$n" ] && { flag="  <-- DIFFERENT"; fail=1; }
  printf '%-42s %8s %8s%s\n' "$t" "$o" "$n" "$flag"
done < "$OUT/tables.txt"

say "Objects, policies, triggers"
q() { psql "$1" -At -c "$2"; }
for what in \
  "RLS policies|select count(*) from pg_policies where schemaname='public' and tablename like 'carissa\_%' and tablename not like 'carissa\_backup\_%'" \
  "Triggers|select count(*) from pg_trigger t join pg_class c on c.oid=t.tgrelid where c.relname like 'carissa\_%' and not t.tgisinternal and c.relname not like 'carissa\_backup\_%'" \
  "Functions|select count(*) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.prokind='f' and p.proname like 'carissa\_%' $SKIP_RSVP" \
  "Storage objects (3 Carissa buckets)|select count(*) from storage.objects where bucket_id in ('carissa-resources','spip-uploads','email-attachments')"; do
  label="${what%%|*}"; sql="${what#*|}"
  o=$(q "$OLD_DB_URL" "$sql"); n=$(q "$NEW_DB_URL" "$sql")
  # old project has extra non-Carissa functions/policies filtered by name, so counts should match exactly
  [ "$o" = "$n" ] && ok "$label: $o" || { warn "$label: old=$o new=$n"; fail=1; }
done

say "Anything left pointing at the old project?"
left=$(psql "$NEW_DB_URL" -At -c "select count(*) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.prokind='f' and p.proname like 'carissa\\_%' and pg_get_functiondef(p.oid) like '%${OLD_REF}%'")
[ "$left" = "0" ] && ok "no function mentions ${OLD_REF}" || { warn "$left function(s) still mention the old project"; fail=1; }

if [ -n "${TRACKER_HOST:-}" ]; then
  say "Live endpoints on https://$TRACKER_HOST"
  for p in / /api/health /school-crest.png; do
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 "https://$TRACKER_HOST$p" || true)
    echo "   $p -> $code"
  done
  echo "   (/api/health may be 404 if the Worker has no such route. 200 on / is what matters.)"
fi
echo
[ $fail = 0 ] && ok "All checks passed" || { warn "Some checks failed. Do not cut over yet."; exit 1; }
