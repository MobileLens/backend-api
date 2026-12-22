#!/bin/sh
# Do crona co 5 minut: wysyła wiadomość na ALERT_URL (backup.env), gdy /health nie odpowiada, dysk jest zajęty w ponad
# 80% albo od dawna nie udała się kopia zapasowa. Jedna wiadomość na awarię i jedna po jej ustaniu.
set -u
umask 077

BASE="${MOBILENS_DIR:-$(cd "$(dirname "$0")" && pwd)}"   # katalog repozytorium
[ ! -e "$BASE/backup.env" ] || . "$BASE/backup.env"
[ -n "${ALERT_URL:-}" ] || { echo "[monitor] brak ALERT_URL w $BASE/backup.env" >&2; exit 1; }

# Przez adres publiczny, więc sprawdzamy też DNS, certyfikat i Caddy.
HEALTH_URL="${HEALTH_URL:-https://mobilens.duckdns.org/health}"
DISK_LIMIT=80
STATE="$BASE/backups/.monitor"
mkdir -p "$STATE" || exit 1
undelivered=0

# Treść zwykłym tekstem (ntfy pokazuje ją wprost). Adres przez stdin, bo działa jak hasło i nie może być widoczny w ps.
send() {
  printf 'url = "%s"\n' "$ALERT_URL" | curl -K - -fsS -m 15 -o /dev/null --data-binary "Mobilens: $1" 2>/dev/null && return
  echo "[monitor] nie udało się wysłać: $1" >&2
  undelivered=1
  return 1
}

# Plik stanu powstaje i znika dopiero po dostarczeniu wiadomości, więc nieudana wysyłka jest ponawiana.
problem()   { [ -e "$STATE/$1" ] || { send "$2" && touch "$STATE/$1"; }; }
recovered() { [ ! -e "$STATE/$1" ] || { send "$2" && rm -f "${STATE:?}/${1:?}"; }; }

# Alarm dopiero po dwóch nieudanych próbach z rzędu: wdrożenie to chwila przerwy. Liczy się tylko 200, nie przekierowanie.
if [ "$(curl -s -m 15 -o /dev/null -w '%{http_code}' "$HEALTH_URL")" = 200 ]; then
  rm -f "${STATE:?}/health-failed-once"
  recovered health "API znowu odpowiada"
elif [ -e "$STATE/health-failed-once" ]; then
  problem health "API nie odpowiada ($HEALTH_URL)"
else
  touch "$STATE/health-failed-once"
fi

# Najbardziej zajęty z dysków; odwołanie alarmu 3 punkty niżej, żeby wiadomości nie przychodziły na zmianę.
used=$(df -P / "$BASE" /var/lib/docker 2>/dev/null | tail -n +2 | tr -s ' ' | cut -d ' ' -f 5 | tr -d % | sort -n | tail -n 1)
if [ -z "$used" ]; then
  echo "[monitor] nie udało się odczytać zajętości dysku" >&2
elif [ "$used" -gt "$DISK_LIMIT" ]; then
  problem disk "dysk zajęty w $used%"
elif [ "$used" -le $((DISK_LIMIT - 3)) ]; then
  recovered disk "dysk zajęty już tylko w $used%"
fi

# Znaczniki zapisują backup.sh (codziennie, stąd 26 h) i backup-media.sh (najrzadziej raz na tydzień, stąd 8 dni).
backup_age() {
  [ -e "$BASE/backups/last-$1-ok" ] || return 0
  if [ -n "$(find "$BASE/backups/last-$1-ok" -mmin +"$2")" ]; then
    problem "backup-$1" "od dawna nie udała się kopia zapasowa ($3)"
  else
    recovered "backup-$1" "kopia zapasowa ($3) znowu działa"
  fi
}
backup_age db 1560 "baza"
backup_age media 11520 "zdjęcia"

exit "$undelivered"
