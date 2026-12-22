# Wdrożenie i utrzymanie

API działa na Cloudflare: Worker `mobilens-api`, baza D1, zdjęcia w R2, miniatury z Cloudflare Images, poczta z Email Service.
Polecenia uruchamiaj w katalogu `api`, na komputerze z Node 22, w **Git Bash** (PowerShell psuje cudzysłowy w JSON).

- [Pierwsza konfiguracja](#pierwsza-konfiguracja)
- [Zwykłe wdrożenie](#zwykłe-wdrożenie)
- [Przeniesienie danych z VPS](#przeniesienie-danych-z-vps)
- [Dzień przełączenia](#dzień-przełączenia)
- [Powrót](#powrót)
- [Sprawdzenie](#sprawdzenie)
- [Przełączniki](#przełączniki)
- [Kopie i odtwarzanie](#kopie-i-odtwarzanie)
- [Logi i alarmy](#logi-i-alarmy)
- [Porządki po przeniesieniu](#porządki-po-przeniesieniu)

Instrukcja starego serwera: `git show vps-last:DEPLOY.md`. Do końca przenosin **nie rób na nim `git pull`**: ta wersja tam nie działa.

## Pierwsza konfiguracja

W panelu Cloudflare, na koncie z domeną `mobilens.tech`:

- [ ] **Workers Paid** (5 USD miesięcznie). Plan darmowy daje za mało czasu procesora na sprawdzanie haseł.
- [ ] **R2**: włącz.
- [ ] **Email Sending**: dodaj domenę `mobilens.tech` i poczekaj, aż będzie zweryfikowana. Nowe konto ma niski dzienny limit
  maili, więc zrób to na początku.

Potem:

```bash
npm ci
npx cf auth login
npx cf auth whoami                                             # numer konta -> ACCOUNT_ID
npx cf d1 create --name mobilens-staging --jurisdiction eu     # "uuid" -> DATABASE_ID.staging
npx cf d1 create --name mobilens --jurisdiction eu             # "uuid" -> DATABASE_ID.production
```

Wpisz numery w `cloudflare.config.ts` i zapisz je w repozytorium (to nie są sekrety). Jurysdykcji nie da się zmienić później.

**Magazyn plików.** Dla staging powtórz to samo z `S=-staging`:

```bash
S=
npx cf r2 buckets create --name mobilens-media$S --cf-r2-jurisdiction eu
npx cf r2 buckets create --name mobilens-backups$S --cf-r2-jurisdiction eu
npx cf r2 buckets lifecycle replace mobilens-media$S --cf-r2-jurisdiction eu --rules '[
  {"id":"tmp","enabled":true,"conditions":{"prefix":"tmp/"},
   "deleteObjectsTransition":{"condition":{"type":"Age","maxAge":86400}},
   "abortMultipartUploadsTransition":{"condition":{"type":"Age","maxAge":86400}}},
  {"id":"trash","enabled":true,"conditions":{"prefix":"trash/"},
   "deleteObjectsTransition":{"condition":{"type":"Age","maxAge":2419200}}}]'
npx cf r2 buckets lifecycle replace mobilens-backups$S --cf-r2-jurisdiction eu --rules '[
  {"id":"old","enabled":true,"conditions":{"prefix":""},
   "deleteObjectsTransition":{"condition":{"type":"Age","maxAge":2419200}}}]'
```

Nie włączaj publicznego dostępu do bucketów. O tym, kto widzi zdjęcie, decyduje API.

**Sekrety.** Utwórz `api/secrets.production.json` (git go pomija) i osobny `secrets.staging.json`:

```json
{ "BETTER_AUTH_SECRET": "…", "D1_REST_API_TOKEN": "…" }
```

- `BETTER_AUTH_SECRET` na produkcji: **ta sama wartość co w `.env` na VPS**. Inna wyloguje wszystkich. Na staging: `openssl rand -hex 32`.
- `D1_REST_API_TOKEN`: token API z uprawnieniem *D1: Edit* tylko dla tego konta. Służy do nocnych kopii bazy.

Podaje się je raz, przy pierwszym wdrożeniu; następne je zachowują:

```bash
npx cf d1 migrations apply <DATABASE_ID.staging> --dir drizzle
npm run deploy:staging -- --secrets-file secrets.staging.json
```

Potem przenieś sekrety do menedżera haseł i usuń oba pliki.

## Zwykłe wdrożenie

Testy na GitHubie dla wdrażanego commita muszą być zielone. Najpierw staging, potem to samo z `production`:

```bash
npx cf d1 migrations apply <DATABASE_ID.staging> --dir drizzle      # tylko gdy są nowe pliki w drizzle/
npm run deploy:staging
```

Migracja działa, zanim wystartuje nowy kod, więc stary musi umieć na niej pracować: najpierw dodajemy, usuwamy w następnym
wdrożeniu. Poprzednią wersję kodu przywraca się w panelu (Worker → Deployments → Rollback); bazy to nie cofa.

## Przeniesienie danych z VPS

Zrób całość najpierw na **staging**, z prawdziwymi danymi, a w [dzień przełączenia](#dzień-przełączenia) drugi raz na produkcji.
Dane użytkowników trafiają przy tym na Twój komputer: katalog `przenosiny` trzymaj poza repozytorium i usuń na końcu.

### Filmy

Nowa wersja nie obsługuje filmów, a `prepare` zatrzyma się, jeśli jakieś są. Policz je na serwerze:

```bash
docker compose exec -T api sqlite3 /app/data/db.sqlite \
  "SELECT 'video', status, count(*) FROM video GROUP BY status;
   SELECT 'review', r.status, count(*) FROM review_media m JOIN review r ON r.id = m.review_id WHERE m.type = 'video' GROUP BY r.status;
   SELECT 'link in text', id, status FROM review WHERE content_markdown LIKE '%.mp4%' OR content_markdown LIKE '%.mov%' OR content_markdown LIKE '%.webm%';"
```

Jeśli jest coś poza wierszami `deleted`, ustalcie w zespole, czy uprzedzić autorów. Potem dodaj w kroku 3 na końcu
`prepare` parametr `--drop-videos`: przeniesione dane będą bez filmów, a oryginał się nie zmieni.
Recenzje z `link in text` popraw ręcznie po przeniesieniu.

### 1. Skopiuj dane z serwera

Na serwerze sprawdź `du -sh` obu katalogów zdjęć: tyle miejsca potrzebujesz na komputerze. Potem na komputerze (`SERWER` = adres
w `ssh`; jeśli repozytorium leży jeszcze w `/opt/mobilelens`, popraw ścieżki):

```bash
mkdir -p ~/przenosiny/storage && cd ~/przenosiny
ssh SERWER 'sh /opt/mobilens/backup.sh'                                     # musi wypisać "Kopia bazy: …"
scp SERWER:/opt/mobilens/backups/db-RRRR-MM-DD.sqlite db.sqlite
ssh SERWER 'docker compose -f /opt/mobilens/infra/docker-compose.yml exec -T api tar cf - -C /app/storage files private' | tar xf - -C storage
```

### 2. Doprowadź kopię do ostatniej wersji z VPS

Stara wersja uzupełnia przy starcie brakujące dane i miniatury, także dużych zdjęć, których Cloudflare Images nie przyjmie.

```bash
git -C <repozytorium> archive vps-last api | tar x
cd api && npm ci
export DATABASE_PATH=~/przenosiny/db.sqlite STORAGE_DIR=~/przenosiny/storage BETTER_AUTH_SECRET=lokalny PORT=3900
npm run migrate
npx tsx src/index.ts                  # poczekaj na wpis "[variants] backfill: …" i zatrzymaj (Ctrl+C)
cd .. && unset DATABASE_PATH STORAGE_DIR BETTER_AUTH_SECRET PORT
```

Nie ustawiaj tu `SMTP_*`.

### 3. Przygotuj i wczytaj bazę

```bash
(cd storage && find files private -type f) > pliki.txt
cd <repozytorium>/api
npm run data -- prepare ~/przenosiny/db.sqlite ~/przenosiny/pliki.txt ~/przenosiny/gotowa.sqlite
npm run data -- sql ~/przenosiny/gotowa.sqlite ~/przenosiny/dane.sql
```

`prepare` wypisuje brakujące pliki. Wyjaśnij każdy: takie zdjęcie nie otworzy się też po przeniesieniu.

Baza D1 musi być pusta, po samych migracjach. `import` wczytuje wszystko albo nic. Token to ten sam rodzaj co `D1_REST_API_TOKEN`:

```bash
export CLOUDFLARE_ACCOUNT_ID=…
read -rs CLOUDFLARE_API_TOKEN && export CLOUDFLARE_API_TOKEN      # wklej token i naciśnij Enter
npx cf d1 migrations apply <DATABASE_ID> --dir drizzle
npm run data -- import <DATABASE_ID> ~/przenosiny/dane.sql
npm run data -- export <DATABASE_ID> ~/przenosiny/zrzut.sql
npm run data -- compare ~/przenosiny/gotowa.sqlite ~/przenosiny/zrzut.sql      # musi być "Takie same dane"
```

Porównaj, zanim ktokolwiek użyje nowego API. Żeby zacząć od nowa, utwórz nową bazę i wpisz jej numer w konfiguracji.

### 4. Skopiuj zdjęcia

Potrzebny jest [rclone](https://rclone.org/downloads/) i token R2 (panel → R2 → *Manage API tokens*, *Object Read & Write* tylko dla
tego bucketu). Raz ustaw połączenie `r2` przez `rclone config`: typ `s3`, dostawca `Cloudflare`, endpoint
`https://<ACCOUNT_ID>.eu.r2.cloudflarestorage.com` (**z `.eu`**), `no_check_bucket = true`.

```bash
cd ~/przenosiny/storage
SKIP='--exclude *.tmp --exclude *.mp4 --exclude *.mov --exclude *.webm --exclude videos/**'
for d in files private; do rclone copy $d r2:mobilens-media $SKIP --progress; done       # staging: mobilens-media-staging
for d in files private; do rclone check $d r2:mobilens-media $SKIP --one-way; done       # musi być "0 differences found"
```

## Dzień przełączenia

Zainstalowane aplikacje znają tylko stary adres i **przestaną działać**, dopóki użytkownicy ich nie zaktualizują.

**Wcześniej:**

- [ ] Staging przeszedł całe [Sprawdzenie](#sprawdzenie) na prawdziwych danych, a testowy mail doszedł.
- [ ] `EMAIL_VERIFICATION` w `cloudflare.config.ts` ma wartość `"true"`. Bez działającej poczty nikt nowy się nie zaloguje.
- [ ] Gotowe do wydania: strona, Android i iOS z adresem `api.mobilens.tech`. Aplikacje mogą czekać w sklepach zatwierdzone, ale nieopublikowane.
- [ ] Zdjęcia skopiowane do `mobilens-media` (krok 4). Drugi raz pójdą tylko nowe.
- [ ] Użytkownicy wiedzą o przerwie.

**Tego dnia:**

1. Zamknij stare API. Kontener `api` zostaje włączony, żeby dało się z niego skopiować dane:

   ```bash
   cd /opt/mobilens/infra && docker compose stop caddy
   ```

2. Po minucie powtórz kroki 1-4 z produkcyjną bazą i bucketem. `compare` i `rclone check` muszą się zgadzać.
3. `docker compose stop api`. Od teraz stary serwer niczego nie zmienia.
4. `npm run deploy:production -- --secrets-file secrets.production.json`. To polecenie zakłada też adres `api.mobilens.tech`.
5. Wykonaj [Sprawdzenie](#sprawdzenie) na produkcji, potem opublikuj stronę i aplikacje.
6. Usuń `~/przenosiny` i pliki z sekretami. Unieważnij token R2 i token użyty do importu, jeśli był osobny.

## Powrót

Serwer VPS zostaje przez **14 dni** zatrzymany, ale nieusunięty. Do uruchomienia go z powrotem wystarczy na nim:

```bash
cd /opt/mobilens/infra && docker compose start api caddy
```

**Wszystko, co użytkownicy zapisali po przełączeniu, zostanie wtedy tylko na Cloudflare.** Strona i nowe aplikacje też muszą
wrócić do starego adresu. Dlatego drobne błędy lepiej poprawiać na Cloudflare.

## Sprawdzenie

- [ ] `https://api.mobilens.tech/health` odpowiada `"status":"ok"`.
- [ ] Logowanie na konto sprzed przeniesienia. Reset hasła: mail dochodzi (sprawdź też spam), a link działa.
- [ ] Lista telefonów, filtry, wyszukiwarka, strona telefonu i zdjęcia, także te w treści starych recenzji.
- [ ] Wysłanie JPEG 5 MB, JPEG 40 MB i HEIC. Po chwili są miniatury; przy zdjęciu ponad 20 MB zamiast miniatury jest oryginał.
      Pobrany JPEG nie ma współrzędnych GPS.
- [ ] Zatwierdzone zdjęcie otwiera się bez logowania. Po ukryciu recenzji jej zdjęcia od razu dają 404.
- [ ] Panel administratora: kolejki, scalanie dwóch testowych telefonów, blokada konta testowego.
- [ ] Kopia bazy: panel → Workflows → `mobilens-api-backup` → *Trigger*. W `mobilens-backups` pojawia się `d1/RRRR-MM-DD.sql`.
- [ ] Następnego dnia: w logach są przebiegi `[cron]` bez błędów, a w buckecie nowa kopia.

## Przełączniki

Wartości są w `cloudflare.config.ts`, z opisem. Zmiana działa po wdrożeniu.

| Przełącznik | Kiedy włączyć |
|---|---|
| `EMAIL_VERIFICATION` | gdy testowy mail naprawdę dochodzi |
| `NEW_NOTIFICATION_TYPES` | gdy obie aplikacje i strona obsługują `photo_reviewed` i `review_comment` |
| `REQUIRE_IMAGE_SOURCE` | gdy panel WWW wysyła źródło, autora i licencję zdjęcia telefonu |
| `AUTO_AGGREGATION` | gdy zgłoszenia aparatów ma zatwierdzać zgodność kilku osób zamiast moderatora |

Limity na minutę (`api/src/lib/limits.ts`) Cloudflare liczy osobno w każdej lokalizacji i w przybliżeniu. Limity dobowe,
logowania i maili są w bazie i są dokładne.

## Kopie i odtwarzanie

| Co | Gdzie | Jak długo |
|---|---|---|
| Stan bazy z dowolnej minuty | D1 Time Travel, samo | 30 dni |
| Zrzut bazy, co noc o 2:40 UTC | `mobilens-backups/d1/` | 28 dni |
| Usunięte zdjęcia | `mobilens-media/trash/` | 28 dni |

Skasowane konta, recenzje i zdjęcia znikają więc ze wszystkich kopii **po 30 dniach** (na VPS było 28; sprawdź politykę prywatności).
Kopie leżą na tym samym koncie Cloudflare co baza. Raz w miesiącu pobierz jedną na zaszyfrowany dysk i usuń poprzednią.

**Cofnięcie bazy** (zła migracja, pomyłkowe skasowanie). Traci wszystko, co zapisano później; polecenie wypisze zakładkę, którą
można to odwrócić:

```bash
npx cf d1 time-travel restore <DATABASE_ID> --timestamp 2027-01-15T10:00:00Z
```

Skasowane w tym czasie zdjęcia przenieś z `trash/<ścieżka>` z powrotem na `<ścieżka>`.

**Odtworzenie zrzutu** do nowej bazy; ćwicz to raz na kwartał na osobnej bazie:

```bash
npx cf d1 create --name mobilens-2 --jurisdiction eu
npx cf d1 migrations apply <NOWY_ID> --dir drizzle       # migracje z tej wersji kodu, z której jest zrzut
npm run data -- sql zrzut.sql dane.sql
npm run data -- import <NOWY_ID> dane.sql
```

Porównaj tak jak w [kroku 3](#3-przygotuj-i-wczytaj-bazę), wpisz `NOWY_ID` jako `DATABASE_ID.production` i wdróż.

## Logi i alarmy

```bash
npx cf observability tail --worker mobilens-api
```

Starsze wpisy są w panelu: Worker → Observability. Adresy w logach nie mają parametrów ani tokenów.
Szukaj `[cron]` i `[variants]` (nieudane zadania) oraz `[limits]` (czy limity nie trafiają w zwykłych użytkowników).

Cloudflare sam nie powie, że API nie działa. Ustaw zewnętrzny monitor na `https://api.mobilens.tech/health` (503 = baza nie odpowiada),
a w panelu, w *Notifications*, powiadomienie o kosztach. Raz w tygodniu sprawdź, czy w `mobilens-backups` są świeże pliki.

## Porządki po przeniesieniu

Po 14 dniach spokojnej pracy:

- [ ] Usuń VPS, jego kopie (`/opt/mobilens/backups`, repozytorium restic, archiwa na komputerach) i nazwę w DuckDNS.
- [ ] Usuń z repozytorium: `infra/`, `backup*.sh`, `restic.sh`, `monitor.sh`, `*.env.example`, `env.example`, `deploy-2-drop-video.patch`,
      `api/Dockerfile`, `api/.dockerignore` i zadanie `infra` w `.github/workflows/test.yml`.
- [ ] Usuń z tego pliku rozdziały o przeniesieniu, dniu przełączenia i powrocie.
