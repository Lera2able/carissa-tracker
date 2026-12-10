#!/usr/bin/env bash
# Loads ../export/ into the NEW Supabase project.
# Refuses to run if the new project already contains carissa_* tables, unless FORCE=1.
. "$(dirname "$0")/lib.sh"
need NEW_DB_URL NEW_REF NEW_ANON_KEY OLD_REF
have psql
for f in 10-pre-data 20-functions 30-data 40-post-data; do [ -s "$OUT/$f.sql" ] || die "$OUT/$f.sql missing. Run 01-export-supabase.sh first."; done

existing=$(psql "$NEW_DB_URL" -At -c "select count(*) from pg_tables where schemaname='public' and tablename like 'carissa\_%'")
if [ "$existing" != "0" ] && [ "${FORCE:-0}" != "1" ]; then
  die "The new project already has $existing carissa_* tables. Use a fresh project, or FORCE=1 if you know what you are doing."
fi

say "Extensions"
for ext in pgcrypto "uuid-ossp" pg_net; do
  psql "$NEW_DB_URL" -q -c "create extension if not exists \"$ext\" with schema extensions" >/dev/null 2>&1 \
    && ok "extension $ext" \
    || warn "could not enable $ext (on Supabase enable it under Database > Extensions; pg_net is needed for the intervention e-mail trigger)"
done

say "Preparing the function file for the new project (new URL, new anon key)"
OLD_ANON_KEY_IN_DUMP=$(grep -oE 'eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}' "$OUT/20-functions.sql" | sort -u | head -1 || true)
cp "$OUT/20-functions.sql" "$OUT/20-functions.new.sql"
sed -i "s#${OLD_REF}#${NEW_REF}#g" "$OUT/20-functions.new.sql"
if [ -n "$OLD_ANON_KEY_IN_DUMP" ]; then
  sed -i "s#${OLD_ANON_KEY_IN_DUMP}#${NEW_ANON_KEY}#g" "$OUT/20-functions.new.sql"
  ok "replaced the old anon key inside carissa_send_intervention_email()"
fi
grep -q "$OLD_REF" "$OUT/20-functions.new.sql" && die "Old project reference still present in the function file"

run() { say "$1"; psql "$NEW_DB_URL" -v ON_ERROR_STOP=1 -q --single-transaction -f "$2" >/dev/null; ok "$1"; }
run "Schema"                       "$OUT/10-pre-data.sql"
run "Functions"                    "$OUT/20-functions.new.sql"
run "Data"                         "$OUT/30-data.sql"
run "Constraints, triggers, RLS"   "$OUT/40-post-data.sql"
run "Storage policies"             "$KIT/sql/storage-policies.sql"

say "Imported. Next: 03-copy-storage.mjs, then 04-deploy-edge-functions.sh"
