#!/usr/bin/env bash
# Shared helpers. Source this from the numbered scripts.
set -Eeuo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KIT="$(cd "$HERE/.." && pwd)"
OUT="${OUT:-$KIT/export}"
mkdir -p "$OUT"

[ -f "$HERE/config.env" ] || { echo "Missing $HERE/config.env. Copy config.example.env to config.env and fill it in." >&2; exit 1; }
# Read config.env as plain KEY=VALUE lines (not as shell code), so passwords may contain & ; $ ! and so on.
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in ''|\#*) continue;; esac
  key="${line%%=*}"; val="${line#*=}"
  [[ "$key" =~ ^[A-Z][A-Z0-9_]*$ ]] || continue
  val="${val%\"}"; val="${val#\"}"; val="${val%\'}"; val="${val#\'}"
  export "$key=$val"
done < "$HERE/config.env"

say()  { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }
ok()   { printf '\033[1;32m OK \033[0m %s\n' "$*"; }
warn() { printf '\033[1;33mWARN\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31mFAIL\033[0m %s\n' "$*" >&2; exit 1; }
need() { for v in "$@"; do [ -n "${!v:-}" ] || die "Set $v in scripts/config.env"; done; }
have() { command -v "$1" >/dev/null 2>&1 || die "'$1' is not installed. See docs/00-prerequisites.md"; }

# Tables to move: every public.carissa_* table or view, minus backups and EXCLUDE_TABLES, plus EXTRA_TABLES.
table_list() {
  local db="$1" t
  psql "$db" -At -v ON_ERROR_STOP=1 -c "
    select c.relname from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where n.nspname='public' and c.relkind in ('r','p','v')
      and c.relname like 'carissa\_%' and c.relname not like 'carissa\_backup\_%'
    order by 1" | while read -r t; do
      case " $EXCLUDE_TABLES " in *" $t "*) continue;; esac
      echo "$t"
    done
  for t in $EXTRA_TABLES; do echo "$t"; done
}
