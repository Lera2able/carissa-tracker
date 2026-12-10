#!/usr/bin/env bash
# Exports the Carissa part of the old Supabase project into ../export/.
# Read-only on the old project. Safe to run more than once.
. "$(dirname "$0")/lib.sh"
need OLD_DB_URL
have psql; have pg_dump

say "Working out which tables belong to Carissa"
table_list "$OLD_DB_URL" | sort -u > "$OUT/tables.txt"
[ -s "$OUT/tables.txt" ] || die "No carissa_* tables found. Check OLD_DB_URL."
cat "$OUT/tables.txt" | sed 's/^/   /'
ok "$(wc -l < "$OUT/tables.txt") tables/views"

TARGS=()
while read -r t; do TARGS+=(-t "public.$t"); done < "$OUT/tables.txt"
COMMON=(--no-owner --schema=public "${TARGS[@]}")

say "Schema (tables, sequences, view)"
pg_dump "$OLD_DB_URL" "${COMMON[@]}" --section=pre-data  -f "$OUT/10-pre-data.sql"
say "Data"
pg_dump "$OLD_DB_URL" "${COMMON[@]}" --section=data      -f "$OUT/30-data.sql" --disable-triggers
say "Constraints, indexes, triggers, RLS policies"
pg_dump "$OLD_DB_URL" "${COMMON[@]}" --section=post-data -f "$OUT/40-post-data.sql"

say "Functions"
# The RSVP functions only make sense together with their table, so they follow the table list.
SKIP_RSVP=""
grep -qx 'carissa_rsvp_60th' "$OUT/tables.txt" || SKIP_RSVP="and p.proname not like 'carissa\\_rsvp\\_%'"
{
  echo "-- Carissa functions, exported $(date -u +%FT%TZ)"
  psql "$OLD_DB_URL" -At -v ON_ERROR_STOP=1 -c "
    select pg_get_functiondef(p.oid) || ';'
    from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='public' and p.proname like 'carissa\\_%' and p.prokind='f' $SKIP_RSVP
    order by p.proname"
} > "$OUT/20-functions.sql"
ok "$(grep -c 'CREATE OR REPLACE FUNCTION' "$OUT/20-functions.sql") functions"

say "Record row counts (used later by 09-verify.sh)"
: > "$OUT/rowcounts.old.tsv"
while read -r t; do
  n=$(psql "$OLD_DB_URL" -At -c "select count(*) from public.\"$t\"")
  printf '%s\t%s\n' "$t" "$n" >> "$OUT/rowcounts.old.tsv"
done < "$OUT/tables.txt"
ok "saved rowcounts.old.tsv"

if [ -n "${OLD_ACCESS_TOKEN:-}" ] && command -v supabase >/dev/null 2>&1; then
  say "Edge Function source"
  mkdir -p "$OUT/functions-src/supabase"
  ( cd "$OUT/functions-src"
    [ -f supabase/config.toml ] || supabase init --force >/dev/null 2>&1 || true
    for f in notify-intervention mark-staff-assessment; do
      SUPABASE_ACCESS_TOKEN="$OLD_ACCESS_TOKEN" supabase functions download "$f" --project-ref "$OLD_REF" --use-api \
        && ok "downloaded $f" || warn "could not download $f (copy it from the dashboard: Edge Functions > $f > Code)"
    done )
else
  warn "Skipping Edge Functions: set OLD_ACCESS_TOKEN and install the supabase CLI, or copy the two functions by hand (docs/03-supabase.md, step 5)"
fi

say "Done. Everything is in $OUT"
echo "This folder holds learner and parent personal data. Keep it private and delete it when the takeover is signed off."
