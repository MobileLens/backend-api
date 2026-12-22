#!/bin/sh
# Kopia bazy: backups/db-RRRR-MM-DD.sqlite, a gdy w backup.env jest RESTIC_REPOSITORY, także zaszyfrowana
# kopia poza serwerem. Konfiguracja i próba odtworzenia: DEPLOY.md.
set -eu
umask 077   # w kopii są dane użytkowników

BASE="${MOBILENS_DIR:-$(cd "$(dirname "$0")" && pwd)}"   # katalog repozytorium
[ ! -e "$BASE/backup.env" ] || . "$BASE/backup.env"

BACKUP_DIR="$BASE/backups"
DEST="$BACKUP_DIR/db-$(date +%Y-%m-%d).sqlite"
PARTIAL="$DEST.$$.partial"
TMP="/tmp/backup-$$.sqlite"   # w kontenerze

# </dev/null: exec nie może połknąć kolejnych poleceń wklejonych do terminala
dc() { docker compose -f "$BASE/infra/docker-compose.yml" "$@" </dev/null; }
fail() { echo "[$(date)] BŁĄD: $1" >&2; explained=1; exit 1; }

cleanup() {
  rm -f "${PARTIAL:?}"
  dc exec -T api rm -f "${TMP:?}" "${TMP:?}-journal" "${TMP:?}-wal" "${TMP:?}-shm" >/dev/null 2>&1 || true
}
explained=""
finish() {
  code=$?
  cleanup
  # błąd polecenia (set -e), którego skrypt sam nie opisał
  [ "$code" = 0 ] || [ -n "$explained" ] || echo "[$(date)] BŁĄD: kopia bazy nie powstała (kod $code)" >&2
}
trap finish EXIT
trap 'exit 1' HUP INT TERM

mkdir -p "$BACKUP_DIR"

# .backup daje spójną kopię także wtedy, gdy API właśnie zapisuje
dc exec -T api sqlite3 /app/data/db.sqlite ".backup '$TMP'"

# Pusta baza też przechodzi integrity_check, więc sprawdzamy również, czy jest w niej tabela telefonów.
check=$(dc exec -T api sqlite3 "$TMP" \
  "PRAGMA integrity_check; SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = 'smartphone';")
[ "$check" = "ok
1" ] || fail "kopia bazy nie przeszła integrity_check"

# Do pliku .partial; właściwa nazwa dopiero dla całej, sprawdzonej kopii.
dc exec -T api cat "$TMP" > "$PARTIAL"
sum_in=$(dc exec -T api sha256sum "$TMP")
sum_out=$(sha256sum "$PARTIAL")
[ -n "$sum_in" ] && [ "${sum_in%% *}" = "${sum_out%% *}" ] || fail "kopia bazy nie skopiowała się w całości"
mv -f "$PARTIAL" "$DEST"
echo "[$(date)] Kopia bazy: $DEST"

if [ -n "${RESTIC_REPOSITORY:-}" ]; then
  sh "$BASE/restic.sh" unlock      # usuwa tylko blokady po przerwanych uruchomieniach
  sh "$BASE/restic.sh" backup --host mobilens --tag db "/backups/${DEST##*/}"
  sh "$BASE/restic.sh" forget --host mobilens --tag db --group-by host,tags \
    --keep-within 28d --prune --max-unused 0
  echo "[$(date)] Kopia bazy poza serwerem gotowa"
fi

# Dopiero tutaj: po nieudanej kopii (set -e) stare zostają.
find "$BACKUP_DIR" -maxdepth 1 -name "db-*.sqlite*" -mtime +14 -delete
touch "$BACKUP_DIR/last-db-ok"     # sprawdza monitor.sh
