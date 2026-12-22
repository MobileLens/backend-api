# Mobilens Backend

REST API na **Hono + TypeScript**, działa na Cloudflare Workers: baza D1 (SQLite) z Drizzle ORM, better-auth, zdjęcia w R2,
miniatury z Cloudflare Images, poczta z Email Service.

| Gdzie | Co |
|---|---|
| `api/` | kod, migracje (`drizzle/`) i testy (`test/`) |
| `api/cloudflare.config.ts` | wszystkie ustawienia z opisem |
| `api/scripts/migrate.ts` | przenoszenie danych do D1 i odtwarzanie kopii |
| `api/MOBILENS_API_FOR_FRONTEND.md` | opis API dla aplikacji i strony |
| `DEPLOY.md` | wdrożenie, przeniesienie z VPS, kopie, odtwarzanie |
| `infra/`, `*.sh`, `*env.example` | stary serwer; do usunięcia po przenosinach |

## Uruchomienie lokalnie

Potrzebny jest Node 22. Konto Cloudflare nie: baza i pliki są na komputerze, w `api/.cloudflare/`.

```bash
cd api
npm ci
npm run migrate:local
npm run dev           # http://localhost:3000
```

Treść maili pojawia się w logu.

## Testy

```bash
npm run typecheck
npm run lint                                          # m.in. zapomniane await
npm test                                              # wszystkie
node --import tsx --import ./test/workers-stub.ts --test test/limits.test.ts     # jeden plik
TEST_LOG=1 npm test                                   # z logami API
```

Testy wysyłają żądania do prawdziwego API na lokalnej bazie D1 i R2. `worker.test.ts` buduje Workera i uruchamia go tak jak
Cloudflare. GitHub uruchamia wszystko przy każdym pushu i pull requeście.

## Zapis do bazy

D1 nie ma transakcji, w których można czytać i pisać. Gdy zapis zależy od wcześniejszego odczytu, użyj `atomically()`
(`src/db/atomically.ts`): zapisy idą razem na końcu, a jeśli ktoś w międzyczasie zmienił dane, całość liczy się od nowa.

## Zmiana w bazie

Zmień `api/src/db/schema.ts`, uruchom `npm run generate` i przeczytaj powstały plik w `api/drizzle/`. Migracja działa na
serwerze, zanim wystartuje nowe API, więc stare musi umieć na niej pracować: najpierw dodajemy, usuwamy w następnym wdrożeniu.
