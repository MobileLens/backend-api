#!/bin/sh
# Kopia zdjęć. Z RESTIC_REPOSITORY w backup.env: przyrostowa, zaszyfrowana, poza serwerem.
# Bez tego: pełne archiwum backups/media-RRRR-MM-DD.tar na tym samym dysku. Szczegóły: DEPLOY.md.
set -eu
umask 077

BASE="${MOBILENS_DIR:-$(cd "$(dirname "$0")" && pwd)}"   # katalog repozytorium
[ ! -e "$BASE/backup.env" ] || . "$BASE/backup.env"

BACKUP_DIR="$BASE/backups"
DEST="$BACKUP_DIR/media-$(date +%Y-%m-%d).tar"
PARTIAL="$DEST.$$.partial"

dc() { docker compose -f "$BASE/infra/docker-compose.yml" "$@" </dev/null; }
fail() { echo "[$(date)] BŁĄD: $1" >&2; explained=1; exit 1; }

explained=""
finish() {
  code=$?
  rm -f "${PARTIAL:?}"
  # błąd polecenia (set -e), którego skrypt sam nie opisał
  [ "$code" = 0 ] || [ -n "$explained" ] || echo "[$(date)] BŁĄD: kopia zdjęć nie powstała (kod $code)" >&2
}
trap finish EXIT
trap 'exit 1' HUP INT TERM

mkdir -p "$BACKUP_DIR"

if [ -n "${RESTIC_REPOSITORY:-}" ]; then
  sh "$BASE/restic.sh" unlock      # usuwa tylko blokady po przerwanych uruchomieniach
  sh "$BASE/restic.sh" backup --host mobilens --tag media /media/files /media/private
  # Skasowane pliki (także filmy) mają naprawdę zniknąć po 28 dniach: forget usuwa stare migawki, --prune dane,
  # których żadna migawka już nie używa, a --max-unused 0 także resztki (domyślnie restic zostawia do 5%).
  sh "$BASE/restic.sh" forget --host mobilens --tag media --group-by host,tags \
    --keep-within 28d --prune --max-unused 0
  echo "[$(date)] Kopia zdjęć poza serwerem gotowa"
else
  # Pełny dysk zatrzymałby też bazę, więc bez miejsca na całe archiwum nawet nie zaczynamy.
  sizes=$(dc exec -T api du -sk /app/storage/files /app/storage/private)
  need_kb=512000   # zapas, żeby kopia nie zajęła dysku do końca
  for kb in $(echo "$sizes" | cut -f1); do need_kb=$((need_kb + kb)); done
  free_kb=$(df -Pk "$BACKUP_DIR" | tail -n 1 | tr -s ' ' | cut -d ' ' -f 4)
  [ "$free_kb" -ge "$need_kb" ] || fail "za mało miejsca na archiwum: wolne $free_kb KB, potrzeba $need_kb KB"

  dc exec -T api tar cf - -C /app/storage files private > "$PARTIAL"
  [ -s "$PARTIAL" ] || fail "archiwum jest puste"
  # Całe archiwum kończy się 1024 zerami; samo "tar tf" nie zawsze zgłasza ucięty plik.
  tar tf "$PARTIAL" > /dev/null && [ "$(tail -c 1024 "$PARTIAL" | tr -d '\0' | wc -c)" -eq 0 ] \
    || fail "archiwum jest niepełne albo uszkodzone"
  mv -f "$PARTIAL" "$DEST"
  echo "[$(date)] Kopia zdjęć: $DEST ($(du -h "$DEST" | cut -f1))"
fi

# Dopiero tutaj: po nieudanej kopii (set -e) stare zostają. Z resticiem w ten sposób znikają też dawne archiwa .tar.
find "$BACKUP_DIR" -maxdepth 1 -name "media-*.tar*" -mtime +28 -delete
touch "$BACKUP_DIR/last-media-ok"  # sprawdza monitor.sh
