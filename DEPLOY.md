# Wdrożenie i utrzymanie

API działa na Cloudflare: Worker `mobilens-api`, baza D1, zdjęcia w R2, miniatury z Cloudflare Images, poczta z Email Service.
Polecenia uruchamiaj w katalogu `api`, na komputerze z Node 22, w PowerShellu albo w Git Bash.

**Cloudflare zaczyna od pustej bazy.** Kont, telefonów, zdjęć i recenzji ze starego serwera nie przenosimy.

- [Pierwsza konfiguracja](#pierwsza-konfiguracja)
- [Zwykłe wdrożenie](#zwykłe-wdrożenie)
- [Pierwszy administrator](#pierwszy-administrator)
- [Dzień przełączenia](#dzień-przełączenia)
- [Powrót](#powrót)
- [Sprawdzenie](#sprawdzenie)
- [Przełączniki](#przełączniki)
- [Kopie i odtwarzanie](#kopie-i-odtwarzanie)
- [Logi i alarmy](#logi-i-alarmy)
- [Porządki po przełączeniu](#porządki-po-przełączeniu)

Instrukcja starego serwera: `git show 7370030:DEPLOY.md`. Do dnia przełączenia **nie rób na nim `git pull`**: ta wersja tam nie działa.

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

**Magazyn plików.** Tworzy buckety i reguły, które kasują stare pliki. Można powtórzyć, istniejące pliki zostają:

```bash
npm run storage staging
npm run storage production
```

Każde musi wypisać cztery linie `OK`. Reguły: `tmp/` 1 dzień, `trash/` i kopie bazy 28 dni (`scripts/storage.ts`).

Nie włączaj publicznego dostępu do bucketów. O tym, kto widzi zdjęcie, decyduje API.

**Sekrety.** Utwórz `api/secrets.production.json` (git go pomija) i osobny `secrets.staging.json`:

```json
{ "BETTER_AUTH_SECRET": "…", "D1_REST_API_TOKEN": "…" }
```

- `BETTER_AUTH_SECRET`: nowy, inny na staging i na produkcji. Późniejsza zmiana wyloguje wszystkich i zepsuje klucz logowania w bazie:
  `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
- `D1_REST_API_TOKEN`: token API z uprawnieniem *D1: Edit* tylko dla tego konta. Służy do nocnych kopii bazy.

Podaje się je raz, przy pierwszym wdrożeniu; następne je zachowują:

```bash
npx cf d1 migrations apply b43bcf2d-bdda-4299-adb5-176036388f9a --dir drizzle
npm run deploy:staging -- --secrets-file secrets.staging.json
```

Potem przenieś sekrety do menedżera haseł i usuń oba pliki.

## Zwykłe wdrożenie

Testy na GitHubie dla wdrażanego commita muszą być zielone. Najpierw staging, potem to samo z `production` i numerem bazy
produkcyjnej z `cloudflare.config.ts`:

```bash
npx cf d1 migrations apply b43bcf2d-bdda-4299-adb5-176036388f9a --dir drizzle      # tylko gdy są nowe pliki w drizzle/
npm run deploy:staging
```

Migracja działa, zanim wystartuje nowy kod, więc stary musi umieć na niej pracować: najpierw dodajemy, usuwamy w następnym
wdrożeniu. Poprzednią wersję kodu przywraca się w panelu (Worker → Deployments → Rollback); bazy to nie cofa.

## Pierwszy administrator

W nowej bazie nikt nie ma uprawnień, a kolejne role nadaje się dopiero z konta administratora. Zarejestruj się, kliknij link z maila
i nadaj sobie rolę (`ADRES` = Twój e-mail, małymi literami):

```bash
npx cf d1 query <DATABASE_ID> --sql "UPDATE user SET role = 'admin' WHERE email = 'ADRES' AND email_verified = 1 RETURNING role"
```

Odpowiedź musi zawierać `"role": "admin"`. Puste `results` oznacza zły adres albo niepotwierdzone konto.

## Dzień przełączenia

Zainstalowane aplikacje znają tylko stary adres i **przestaną działać**, dopóki użytkownicy ich nie zaktualizują.
Wszyscy zakładają konta od nowa, a stare recenzje i zdjęcia znikają. Uprzedź o tym użytkowników.

**Wcześniej** (stare API może wtedy działać):

- [ ] Staging przeszedł całe [Sprawdzenie](#sprawdzenie).
- [ ] Produkcja: `npx cf d1 migrations apply <DATABASE_ID.production> --dir drizzle`, potem
      `npm run deploy:production -- --secrets-file secrets.production.json`. To polecenie zakłada też adres `api.mobilens.tech`.
- [ ] Produkcja ma [administratora](#pierwszy-administrator), przeszła [Sprawdzenie](#sprawdzenie), a dane testowe są usunięte.
- [ ] W katalogu są marki i telefony, od których chcecie zacząć. Bez nich strona i aplikacje są puste.
- [ ] Gotowe do wydania: strona, Android i iOS z adresem `api.mobilens.tech`. Aplikacje mogą czekać w sklepach zatwierdzone, ale nieopublikowane.

**Tego dnia:**

1. Opublikuj stronę i aplikacje, sprawdź na nich rejestrację i logowanie.
2. Zatrzymaj stare API: `cd /opt/mobilens/infra && docker compose stop caddy api`.

## Powrót

Serwer VPS zostaje przez **14 dni** zatrzymany, ale nieusunięty. Uruchamia go `docker compose start api caddy` w `/opt/mobilens/infra`.
Wróci ze starymi danymi, a **wszystko, co zapisano po przełączeniu, zostanie tylko na Cloudflare**. Strona i nowe aplikacje też
muszą wtedy wrócić do starego adresu. Dlatego drobne błędy lepiej poprawiać na Cloudflare.

## Sprawdzenie

- [ ] `https://api.mobilens.tech/health` odpowiada `"status":"ok"`.
- [ ] Rejestracja, mail z potwierdzeniem i logowanie. Reset hasła: mail dochodzi (sprawdź też spam), a link działa.
- [ ] Lista telefonów, filtry, wyszukiwarka, strona telefonu i zdjęcia.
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
| `EMAIL_VERIFICATION` | włączone na staging i produkcji; wyłącz tylko, gdy poczta przestanie działać |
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

Skasowane konta, recenzje i zdjęcia znikają więc ze wszystkich kopii **po 30 dniach** (sprawdź, czy tak mówi polityka prywatności).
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
npm run data -- export <NOWY_ID> nowy.sql
npm run data -- compare zrzut.sql nowy.sql               # musi być "Takie same dane"
```

`import` i `export` potrzebują zmiennych `CLOUDFLARE_ACCOUNT_ID` i `CLOUDFLARE_API_TOKEN` (token taki jak `D1_REST_API_TOKEN`).
Baza musi być pusta, po samych migracjach; `import` wczytuje wszystko albo nic. Zrzuty zawierają dane użytkowników: trzymaj je poza
repozytorium i usuń po wszystkim.

Potem wpisz `NOWY_ID` jako `DATABASE_ID.production` i wdróż.

## Logi i alarmy

```bash
npx cf observability tail --worker mobilens-api
```

Starsze wpisy są w panelu: Worker → Observability. Adresy w logach nie mają parametrów ani tokenów.
Szukaj `[cron]` i `[variants]` (nieudane zadania) oraz `[limits]` (czy limity nie trafiają w zwykłych użytkowników).

Cloudflare sam nie powie, że API nie działa. Ustaw zewnętrzny monitor na `https://api.mobilens.tech/health` (503 = baza nie odpowiada),
a w panelu, w *Notifications*, powiadomienie o kosztach. Raz w tygodniu sprawdź, czy w `mobilens-backups` są świeże pliki.

## Porządki po przełączeniu

Po 14 dniach spokojnej pracy:

- [ ] Usuń VPS, jego kopie (`/opt/mobilens/backups`, repozytorium restic, archiwa na komputerach) i nazwę w DuckDNS.
- [ ] Usuń polecenie `prepare` z `api/scripts/migrate.ts` (przenosiło bazę z VPS), a z tego pliku rozdziały o dniu przełączenia i powrocie.
