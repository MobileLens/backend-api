#!/bin/sh
# Uruchamia restic z ustawieniami z backup.env, np.: sh restic.sh snapshots
#
# W kontenerze, a nie z pakietu na serwerze, bo:
#  - limit pamięci: przy 1 GB RAM zabraknie jej najwyżej resticowi, a nie API ani Caddy,
#  - wolumen ze zdjęciami jest podłączony tylko do odczytu i nie trzeba znać jego ścieżki ani być rootem,
#  - wersja jest przypięta, więc aktualizacja systemu nie zmieni formatu ani opcji.
# W kontenerze widać: /media (zdjęcia, tylko odczyt) i /backups (katalog backups).
set -eu

BASE="${MOBILENS_DIR:-$(cd "$(dirname "$0")" && pwd)}"   # katalog repozytorium
fail() { echo "[restic] $1" >&2; exit 1; }

[ -e "$BASE/backup.env" ] || fail "brak $BASE/backup.env (wzór: backup.env.example)"
set -a
. "$BASE/backup.env"
set +a

case "${RESTIC_REPOSITORY:-}" in
  s3:*|b2:*|azure:*|rest:*) ;;
  *) fail "RESTIC_REPOSITORY musi zaczynać się od s3:, b2:, azure: albo rest:" ;;
esac
[ -s "${RESTIC_PASSWORD_FILE:-}" ] || fail "RESTIC_PASSWORD_FILE nie wskazuje na plik z hasłem"

# Nazwę wolumenu ze zdjęciami podaje kontener API. Na nowym serwerze (odtwarzanie) może go jeszcze nie być.
media=""
api=$(docker compose -f "$BASE/infra/docker-compose.yml" ps -a -q api)
api=$(echo "$api" | head -n 1)   # po "docker compose run api" bywa ich kilka, wszystkie z tym samym wolumenem
if [ -n "$api" ]; then
  media=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/app/storage"}}{{.Name}}{{end}}{{end}}' "$api")
fi

mkdir -p "$BASE/backups"

# "-e NAZWA" bez wartości: sekrety nie trafiają do listy procesów; nieustawione zmienne są pomijane.
exec docker run --rm --memory 256m --cpu-shares 128 -e GOGC=20 -e GOMAXPROCS=1 \
  -e RESTIC_REPOSITORY -e RESTIC_REST_USERNAME -e RESTIC_REST_PASSWORD \
  -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e AWS_DEFAULT_REGION \
  -e B2_ACCOUNT_ID -e B2_ACCOUNT_KEY -e AZURE_ACCOUNT_NAME -e AZURE_ACCOUNT_KEY -e AZURE_ACCOUNT_SAS \
  -e RESTIC_PASSWORD_FILE=/run/restic-password -v "$RESTIC_PASSWORD_FILE:/run/restic-password:ro,z" \
  -v "$BASE/backups:/backups:z" \
  ${media:+-v "$media:/media:ro"} \
  "${RESTIC_IMAGE:-restic/restic:0.19.1}" --cache-dir /backups/.restic-cache --retry-lock 30m "$@"
