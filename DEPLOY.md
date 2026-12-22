# Wdrożenie i utrzymanie

Polecenia działają na serwerze, w `/opt/mobilens/infra`, chyba że napisano inaczej. Wykonuj je po jednym i czytaj wynik.
Jeśli Docker wymaga `sudo`, dodaj je także przed `sh`.

- [Zmiana nazwy](#zmiana-nazwy)
- [To wdrożenie](#to-wdrożenie)
- [Usunięcie filmów](#usunięcie-filmów)
- [Powrót do poprzedniej wersji](#powrót-do-poprzedniej-wersji)
- [Przełączniki na później](#przełączniki-na-później)
- [Kopie zapasowe](#kopie-zapasowe)
- [Alarmy](#alarmy)
- [Własne adresy](#własne-adresy)

## Zmiana nazwy

To wdrożenie zmienia też adresy z `mobilelens` na `mobilens`. Migracja `0010_mobilens_hosts` zamienia je w treści recenzji,
komentarzy, powiadomień i w adresach zdjęć telefonów, więc **nowe adresy muszą działać, zanim uruchomisz krok 5**. Bez tego
przestaną się otwierać zdjęcia w recenzjach.

**Zanim zaczniesz:**

```bash
nslookup mobilens.duckdns.org       # adres tego serwera, taki sam jak dla mobilelens.duckdns.org
nslookup mobilens.me                # adres hostingu strony
```

- [ ] Oba polecenia pokazują adres. Jeśli nie, najpierw załóż te nazwy; do tego czasu nie wdrażaj tej wersji.
- [ ] Stare nazwy zostają w DNS. Zainstalowane aplikacje znają tylko `mobilelens.duckdns.org`, dlatego Caddy obsługuje oba adresy.
- [ ] Strona działa pod `https://mobilens.me`, a stara przekierowuje na nową.
- [ ] Dostawca poczty pozwala wysyłać z domeny `mobilens.me`. Do tego czasu zostaw w `MAIL_FROM` stary adres.

**W kroku 3** zmień w `.env`: `API_BASE_URL`, `PUBLIC_MEDIA_URL`, `FRONTEND_URL` i `MAIL_FROM` na nowe adresy, a do
`ALLOWED_ORIGINS` **dopisz** nowy adres strony i zostaw stary. Wartości są w `env.example`.

**Katalog na serwerze.** Polecenia niżej używają `/opt/mobilens`. Jeśli repozytorium leży jeszcze w `/opt/mobilelens`, przenieś
je zaraz po kroku 2 i nie rób przerwy przed krokiem 4: Caddy widzi swój plik pod starą ścieżką i bez odtworzenia kontenera nie
wstałby po restarcie serwera. Do tego czasu zamieniaj w poleceniach `/opt/mobilens` na `/opt/mobilelens`.

```bash
sudo mv /opt/mobilelens /opt/mobilens
crontab -e                           # popraw ścieżki w istniejących liniach
```

Baza i zdjęcia są w wolumenach Dockera o nazwach od katalogu `infra`, więc zostają na miejscu.

## To wdrożenie

Kolejność jest ważna: **najpierw kopie, potem Caddy, na końcu API**. API rozpoznaje klientów po nagłówku `X-Real-IP`, który
dodaje Caddy, więc nowy Caddyfile musi działać wcześniej.

### 1. Przygotowanie

Na GitHubie testy dla wdrażanego commita muszą być zielone. Na serwerze:

```bash
cd /opt/mobilens
git status --short          # linie z "M" lub "D" = ktoś zmieniał pliki na serwerze: zapisz "git diff" i wyjaśnij to przed dalszymi krokami
git rev-parse HEAD          # zapisz: numer poprzedniej wersji
df -h /                     # poniżej 5 GB wolnego API wstrzymuje wysyłanie zdjęć (MIN_FREE_DISK_GB)
git pull --ff-only          # niczego jeszcze nie uruchamia
```

### 2. Kopie zapasowe

```bash
sh /opt/mobilens/backup.sh
sh /opt/mobilens/backup-media.sh
```

Oba muszą się skończyć linią `Kopia …` i bez `BŁĄD`. Skopiuj powstałe pliki z `/opt/mobilens/backups` na inny komputer (`scp`), chyba że
działają już [kopie poza serwerem](#kopie-zapasowe).

Gdy na dysku nie ma miejsca na archiwum zdjęć, zapisz je od razu na innym komputerze. W **Git Bash**, na Linuksie albo macOS, nie
w PowerShellu, który psuje pliki binarne zapisywane przez `>`:

```bash
ssh SERWER 'docker compose -f /opt/mobilens/infra/docker-compose.yml exec -T api tar cf - -C /app/storage files private' > media.tar
tar tf media.tar > /dev/null && echo OK      # musi być OK
```

### 3. Ustawienia

Porównaj `/opt/mobilens/.env` z `env.example`. Dla tego wdrożenia:

- `NEW_NOTIFICATION_TYPES` i `REQUIRE_IMAGE_SOURCE`: brak albo `false`.
- `SMTP_*`, `MAIL_FROM`: ustawione. Bez nich maile trafiają tylko do logu.
- Nowe adresy: [Zmiana nazwy](#zmiana-nazwy).
- `EMAIL_VERIFICATION=true`, gdy SMTP działa. Jeśli dopiero to włączasz, konta z niepotwierdzonym adresem będą musiały
  go potwierdzić przed następnym logowaniem. Ile ich jest:

  ```bash
  docker compose exec -T api sqlite3 /app/data/db.sqlite "SELECT email_verified, count(*) FROM user GROUP BY email_verified;"
  ```

### 4. Caddy

```bash
cd /opt/mobilens/infra
docker compose exec -T caddy caddy version          # 2.7 lub nowszy; starszy: docker compose pull caddy
docker compose run --rm --no-deps caddy caddy validate --config /etc/caddy/Caddyfile
```

Dalej tylko, gdy na końcu jest `Valid configuration`.

```bash
docker compose up -d --no-deps --force-recreate caddy
docker compose exec -T caddy grep "header_up X-Real-IP" /etc/caddy/Caddyfile
```

Ostatnie polecenie musi pokazać linię `header_up`: kontener widzi wtedy nowy plik. Otwórz stronę i jedno zdjęcie.

Dlaczego nie `caddy reload`: do kontenera podłączony jest pojedynczy plik, a `git pull` zapisuje nowy plik w miejsce starego.
Działający kontener nadal widzi stary, więc `reload` wczytałby poprzednią wersję. Nowy plik podłącza dopiero ponowne
uruchomienie kontenera. `restart` też by to zrobił, ale nie wziąłby zmian z `docker-compose.yml` (rozmiar logów).
`--no-deps` pilnuje, żeby Compose nie ruszył przy tym API.

**Adresy klientów.** Limity liczą się na adres, więc jeszcze przed krokiem 5 sprawdź, czy Caddy widzi prawdziwe:

1. Wejdź telefonem na `https://mobilens.duckdns.org/api/brands` przez Wi-Fi i od razu sprawdź połączenia, które widzi Caddy:

   ```bash
   docker compose exec -T caddy netstat -tn | grep ":443 "
   ```

   W przedostatniej kolumnie ma być publiczny adres telefonu (na telefonie pokaże go np. `ifconfig.me`).
2. Wyłącz Wi-Fi i powtórz: adres ma być inny.

Jeśli jest inaczej, najpierw zajrzyj do tabeli w [kroku 6](#6-adresy-klientów).

### 5. API

```bash
docker compose build        # stara wersja cały czas działa
docker compose up -d        # migracja, potem wymiana API; przerwa zwykle krótsza niż minuta
docker compose ps -a        # migrate: Exited (0), api: healthy
docker compose logs --tail 50 api
```

Jeśli `migrate` skończy się błędem, nowe API nie wystartuje: przeczytaj `docker compose logs migrate`.

Docker czeka do 30 sekund, aż poprzednie API się zatrzyma. W tym czasie kończą się trwające żądania.
Nowy kontener zaczyna z pustym logiem, starego już nie będzie.

### 6. Adresy klientów

Sprawdź, czy API dostaje adresy, które w kroku 4 widział Caddy:

```bash
docker compose logs api | grep "no usable client address"
```

Brak wyniku oznacza, że tak. Taki wpis pojawia się raz po starcie, gdy adresu nie ma albo jest wewnętrzny (`172.…`,
`192.168.…`). Wywołasz go też sam, pytając `/api/…` z tego serwera.

Co zrobić, gdy adresy się nie zgadzają:

| Objaw | Znaczenie | Co zrobić |
|---|---|---|
| `X-Real-IP: missing` | Caddy działa ze starym plikiem | Powtórz krok 4 |
| Wszyscy mają adres `172.…` | Docker zasłania adresy swoim własnym | Limity na adres nie działają wtedy poprawnie, także przy logowaniu. Napraw sieć Dockera |
| Tylko część osób ma `172.…` | To osoby łączące się przez IPv6 | Patrz niżej |
| Wszyscy mają ten sam adres publiczny | Przed serwerem stoi pośrednik | Ustaw `ADDRESS_LIMITS=false` w `.env`, wykonaj `docker compose up -d --no-deps api` i ustaw `trusted_proxies` w Caddyfile |

**IPv6.** Sieć Dockera ma domyślnie tylko IPv4 i połączenia IPv6 przekazuje dalej ze swojego adresu. Dopóki domena nie ma
rekordu AAAA (`nslookup -type=AAAA mobilens.duckdns.org`), wszyscy łączą się przez IPv4 i nie ma tego problemu. Przed
dodaniem rekordu AAAA dopisz w `docker-compose.yml`, w `networks: internal:`, linię `enable_ipv6: true` (Docker 27 lub nowszy),
utwórz sieć od nowa (`docker compose down`, potem `docker compose up -d`; **bez `-v`**, bo to usuwa dane) i powtórz sprawdzenie.

### 7. Sprawdzenie

- [ ] `https://mobilens.duckdns.org/health` i `https://mobilelens.duckdns.org/health` odpowiadają `"status":"ok"`.
- [ ] Zdjęcie w starej recenzji otwiera się na stronie i w już zainstalowanej aplikacji.
- [ ] Strona, aplikacja Android i iOS: lista telefonów, filtry, strona telefonu, zdjęcia.
- [ ] Logowanie, a z nowego konta: mail z potwierdzeniem i mail z resetem hasła dochodzą.
- [ ] Wysłanie dużego zdjęcia (ok. 50 MB) i recenzji ze zdjęciem.
- [ ] Panel administratora: zakładka mediów i liczniki kolejek.
- [ ] Adresy w logach nie mają parametrów. Oba wyniki powinny być zerem:

  ```bash
  docker compose logs api | grep -c "sig="
  docker compose logs caddy | grep -c "sig="
  ```

- [ ] Przez pierwsze dni sprawdzaj, czy limity nie trafiają w zwykłych użytkowników (wartości są w `api/src/lib/limits.ts`):

  ```bash
  docker compose logs api | grep "\[limits\]"
  ```

- [ ] Ustaw crona, [kopie poza serwerem](#kopie-zapasowe) i [alarmy](#alarmy).

## Usunięcie filmów

Dotyczy filmów wgranych przez użytkowników. Tryby wideo aparatów (`camera_video_mode`) zostają.

**Przed wdrożeniem** policz, co jest w bazie:

```bash
docker compose exec -T api sqlite3 /app/data/db.sqlite \
  "SELECT 'video', status, count(*) FROM video GROUP BY status;
   SELECT 'review', r.status, count(*) FROM review_media m JOIN review r ON r.id = m.review_id WHERE m.type = 'video' GROUP BY r.status;
   SELECT 'link in text', id, status FROM review WHERE content_markdown LIKE '%.mp4%' OR content_markdown LIKE '%.mov%' OR content_markdown LIKE '%.webm%';"
```

Jeśli jest coś poza wierszami `deleted`, najpierw ustalcie w zespole, czy uprzedzić autorów. Zapisz wynik `link in text`.

**Po wdrożeniu** (krok 5), gdy nowe filmy nie mogą już dojść, i po udanych kopiach z kroku 2:

1. Wypisz pliki i **przeczytaj listę**. Mają na niej być tylko filmy:

   ```bash
   docker compose exec -T api find /app/storage/files /app/storage/private -type f \
     \( -path '*/videos/*' -o -name '*.mp4' -o -name '*.mov' -o -name '*.webm' \)
   ```

2. Usuń te same pliki:

   ```bash
   docker compose exec -T api find /app/storage/files /app/storage/private -type f \
     \( -path '*/videos/*' -o -name '*.mp4' -o -name '*.mov' -o -name '*.webm' \) -delete
   ```

3. Usuń wiersze:

   ```bash
   docker compose exec -T api sqlite3 -cmd ".timeout 5000" /app/data/db.sqlite \
     "BEGIN; DELETE FROM review_media WHERE type = 'video'; DELETE FROM video; COMMIT;"
   ```

4. Powtórz liczenie: `video` i `review` nie mogą nic pokazać. Recenzje z `link in text` popraw ręcznie.

**Drugie wdrożenie** to osobna zmiana, która usuwa tabelę `video`. Jest gotowa w `deploy-2-drop-video.patch`
(`git apply deploy-2-drop-video.patch`, testy, commit bez pliku `.patch`). Nie łącz jej z tym wdrożeniem: migracja działa przed startem
nowego API, a poprzednia wersja nie działałaby bez tej tabeli. Najpierw muszą być wykonane punkty 1-4 i kilka dni spokojnej pracy.

W kopiach zapasowych filmy zostają jeszcze 28 dni ([dlaczego](#jak-długo-trzymamy-kopie)). Archiwa skopiowane ręcznie na inny
komputer trzeba usunąć samemu.

## Powrót do poprzedniej wersji

Migracje z tego wdrożenia dodają tabele, kolumny i indeksy oraz zamieniają adresy w treściach ([Zmiana nazwy](#zmiana-nazwy)).
Poprzednie API działa na nowej bazie, więc bazy nie trzeba cofać, a nowsze dane zostają. Zamienione adresy zostają nowe i działają,
bo Caddy nadal obsługuje obie nazwy.

```bash
cd /opt/mobilens
git restore --source=NUMER_POPRZEDNIEJ_WERSJI --staged --worktree -- api
cd infra
docker compose build api
docker compose up -d --no-deps api
```

Cofa się tylko katalog `api`: Caddyfile, `docker-compose.yml` i skrypty kopii pasują do obu wersji. `--no-deps` pomija migrację
i nie rusza Caddy. Przed następnym `git pull` przywróć katalog: `git restore --staged --worktree -- api` (w `/opt/mobilens`).

Tak samo można wrócić po usunięciu filmów, ale nie po drugim wdrożeniu, tym bez tabeli `video`. Bazę z kopii przywracaj tylko
wtedy, gdy jest uszkodzona: tracisz wszystko, co zapisano od jej zrobienia ([jak](#odtworzenie)).

## Przełączniki na później

Zmień w `/opt/mobilens/.env`, potem `docker compose up -d --no-deps api`. Samo `restart` nie wczytuje `.env`.

| Zmienna | Włącz (`true`), gdy |
|---|---|
| `NEW_NOTIFICATION_TYPES` | wydane wersje aplikacji Android i iOS pokazują `photo_reviewed` i `review_comment` |
| `REQUIRE_IMAGE_SOURCE` | panel WWW wysyła źródło, autora i licencję zdjęcia telefonu |

## Kopie zapasowe

| | Bez `backup.env` | Z `RESTIC_REPOSITORY` w `backup.env` |
|---|---|---|
| `backup.sh` | `backups/db-DATA.sqlite`, 14 dni | to samo i zaszyfrowana kopia poza serwerem, 28 dni |
| `backup-media.sh` | pełne `backups/media-DATA.tar`, 28 dni | zaszyfrowana kopia poza serwerem, tylko nowe pliki, 28 dni; bez `.tar` |

Kopia na tym samym dysku nie chroni przed utratą serwera, a pełne archiwa z czasem zapełnią dysk. Włącz kopie poza serwerem
przed startem aplikacji.

Obie kopie powstają jako `.partial` i dostają właściwą nazwę dopiero po sprawdzeniu. Stare kopie są usuwane tylko po udanej nowej.

### Włączenie kopii poza serwerem

1. Załóż prywatny bucket (Cloudflare R2, Backblaze B2 lub inny zgodny z S3) i klucz dostępu tylko do niego. **Wyłącz
   przechowywanie starych wersji plików** (w B2: „Keep only the last version”), inaczej skasowane dane zostaną tam na zawsze.
2. Utwórz ustawienia i hasło:

   ```bash
   cd /opt/mobilens
   cp backup.env.example backup.env
   chmod 600 backup.env
   (umask 077; openssl rand -base64 32 > restic-password)
   nano backup.env
   ```

3. Zapisz w menedżerze haseł zawartość `restic-password`, `backup.env` i `.env`. **Bez hasła kopii nie da się odczytać**,
   a tych trzech plików w kopii nie ma.
4. Utwórz repozytorium (tylko raz) i zrób pierwsze kopie:

   ```bash
   sh /opt/mobilens/restic.sh init
   sh /opt/mobilens/backup.sh
   sh /opt/mobilens/backup-media.sh
   sh /opt/mobilens/restic.sh snapshots
   ```

5. Zrób [próbę odtworzenia](#próba-odtworzenia).

`restic.sh` uruchamia restic w kontenerze z limitem 256 MB pamięci, więc na serwerze z 1 GB RAM w razie braku pamięci przerwana
zostanie kopia, a nie API. Zdjęcia widzi tylko do odczytu.

### Cron

Dopisz przez `crontab -e` na koncie, które może używać Dockera (gdy Docker wymaga `sudo`: `sudo crontab -e`; katalog
`backups` należy wtedy do roota i pliki do skopiowania trzeba najpierw udostępnić). Jeśli kopie są już w cronie, zmień istniejące linie:

```cron
15 3 * * *   sh /opt/mobilens/backup.sh       >> /opt/mobilens/backups/backup.log 2>&1
45 3 * * *   sh /opt/mobilens/backup-media.sh >> /opt/mobilens/backups/backup.log 2>&1
*/5 * * * *  sh /opt/mobilens/monitor.sh      >> /opt/mobilens/backups/monitor.log 2>&1
```

Bez kopii poza serwerem uruchamiaj `backup-media.sh` raz w tygodniu (`45 3 * * 0`): każda kopia to pełne archiwum.

### Jak długo trzymamy kopie

Skasowane zdjęcia, filmy i konta mają zniknąć także z kopii, dlatego nie ma kopii miesięcznych ani rocznych:

- `forget --keep-within 28d` usuwa migawki starsze niż 28 dni od najnowszej,
- `--prune` usuwa dane, których żadna migawka już nie używa,
- `--max-unused 0` usuwa także resztki, które restic domyślnie zostawia (do 5%).

Plik skasowany dziś znika więc z kopii po 28 dniach, przy następnej udanej kopii. Gdy kopie przestaną działać, nic nie jest
usuwane. Dawne archiwa `.tar` znikają po 28 dniach także po przejściu na restic.

### Próba odtworzenia

Po włączeniu kopii i potem co kilka miesięcy. Nie rusza działającej bazy ani zdjęć.

```bash
cd /opt/mobilens/infra
mkdir -p ../backups/restore
sh ../restic.sh check --read-data-subset=10%
sh ../restic.sh restore latest --host mobilens --tag db --target /backups/restore
sh ../restic.sh restore latest --host mobilens --tag media --include /media/files/device-images --target /backups/restore
```

Sprawdź odtworzoną bazę i porównaj z działającą. Liczby mają się zgadzać poza tym, co doszło od ostatniej kopii:

```bash
docker compose run --rm --no-deps --user root -v /opt/mobilens/backups/restore:/r:z --entrypoint sh api -c \
  'sqlite3 /r/backups/db-*.sqlite "PRAGMA integrity_check; SELECT count(*) FROM user; SELECT count(*) FROM smartphone; SELECT count(*) FROM photo;"; find /r/media/files/device-images -type f | wc -l'
docker compose exec -T api sh -c \
  'sqlite3 /app/data/db.sqlite "SELECT count(*) FROM user; SELECT count(*) FROM smartphone; SELECT count(*) FROM photo;"; find /app/storage/files/device-images -type f | wc -l'
```

Zapisz datę próby i usuń odtworzone dane: `sudo rm -r /opt/mobilens/backups/restore`.

### Odtworzenie

Na nowym serwerze: Docker, repozytorium w `/opt/mobilens`, z menedżera haseł `.env`, `backup.env` i `restic-password`,
a domena wskazuje na nowy adres. Potem `docker compose build` i `docker compose up --no-start` (tworzy puste wolumeny).

Na działającym serwerze: najpierw `docker compose stop api`.

1. Odtwórz całość (na dysku musi się zmieścić drugi komplet zdjęć). Gdy uszkodzona jest tylko baza, pomiń drugie polecenie:

   ```bash
   cd /opt/mobilens/infra
   mkdir -p ../backups/restore
   sh ../restic.sh restore latest --host mobilens --tag db --target /backups/restore
   sh ../restic.sh restore latest --host mobilens --tag media --target /backups/restore
   ```

2. Wstaw bazę. Pliki `-wal` i `-shm` należą do starej bazy i zepsułyby nową, więc muszą zniknąć razem z nią:

   ```bash
   docker compose run --rm --no-deps --user root -v /opt/mobilens/backups/restore:/r:z --entrypoint sh api -c \
     'set -e; cp /r/backups/db-*.sqlite /app/data/new.sqlite; rm -f /app/data/db.sqlite-wal /app/data/db.sqlite-shm; mv /app/data/new.sqlite /app/data/db.sqlite; chown -R node:node /app/data'
   ```

   W `backups/restore/backups` musi być dokładnie jeden plik; przy kilku polecenie zatrzyma się i niczego nie zmieni.

3. Wstaw zdjęcia:

   ```bash
   docker compose run --rm --no-deps --user root -v /opt/mobilens/backups/restore:/r:z --entrypoint sh api -c \
     'set -e; cp -R /r/media/files /r/media/private /app/storage/; chown -R node:node /app/storage'
   ```

4. `docker compose up -d`, a potem [sprawdzenie](#7-sprawdzenie) i usunięcie `backups/restore`.

Z kopii lokalnej (zamiast punktu 1):

```bash
cd /opt/mobilens
mkdir -p backups/restore/backups backups/restore/media
cp backups/db-DATA.sqlite backups/restore/backups/
tar xf backups/media-DATA.tar -C backups/restore/media
cd infra
```

## Alarmy

`monitor.sh` wysyła wiadomość na `ALERT_URL` z `backup.env`, gdy:

- `/health` nie odpowiada pod publicznym adresem dwa razy z rzędu,
- dysk jest zajęty w ponad 80%,
- od 26 godzin nie udała się kopia bazy albo od 8 dni kopia zdjęć (liczone od pierwszej udanej).

Przychodzi jedna wiadomość na awarię i jedna po jej ustaniu. Najprościej użyć aplikacji [ntfy](https://ntfy.sh) i tematu o
losowej nazwie, bo kto zna nazwę, ten czyta wiadomości. Treść to zwykły tekst w `POST`; Slack i Discord oczekują JSON-a,
więc nie zadziałają bez pośrednika. Bez kopii poza serwerem `backup.env` może zawierać samo `ALERT_URL`.

Sprawdzenie: wpisz na chwilę w `backup.env` `HEALTH_URL=https://mobilens.duckdns.org/api/test` i uruchom
`sh /opt/mobilens/monitor.sh` dwa razy. Przywróć ustawienie i uruchom jeszcze raz: przyjdzie wiadomość o powrocie.

**Potrzebny jest też alarm z zewnątrz**, bo wyłączony serwer sam niczego nie wyśle. Dodaj
`https://mobilens.duckdns.org/health` w usłudze typu UptimeRobot lub Better Stack, co 5 minut, z powiadomieniem dla co najmniej
dwóch osób.

## Własne adresy

`mobilens.duckdns.org` i `mobilelens.duckdns.org` muszą działać dalej: używają ich zainstalowane aplikacje i linki do zdjęć w
zapisanych recenzjach.

1. Dodaj w DNS rekordy A dla `api.mobilens.me` i `media.mobilens.me` z adresem serwera. Poczekaj, aż `nslookup` go pokaże.
2. Dopiero wtedy odkomentuj oba bloki na końcu `infra/Caddyfile`. Bez działającego DNS Caddy nie dostanie certyfikatów.
   Zmianę zrób w repozytorium, a na serwerze wykonaj `git pull` i [krok 4](#4-caddy).
3. Sprawdź `https://api.mobilens.me/health` i jedno zdjęcie pod `https://media.mobilens.me/...` (ta sama ścieżka co po `/media/`).
4. `API_BASE_URL` i `PUBLIC_MEDIA_URL` zmień dopiero po uzgodnieniu z zespołami aplikacji i strony.
