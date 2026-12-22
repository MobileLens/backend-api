# Mobilens Backend

REST API na **Hono + TypeScript** (Node 22): SQLite z Drizzle ORM, better-auth, zdjęcia na dysku serwera.
Przed API stoi Caddy: certyfikaty, a pliki spod `/media` podaje prosto z dysku.

| Gdzie | Co |
|---|---|
| `api/` | kod, migracje (`drizzle/`) i testy (`test/`) |
| `api/MOBILENS_API_FOR_FRONTEND.md` | opis API dla aplikacji i strony |
| `infra/` | `docker-compose.yml` i `Caddyfile` |
| `env.example` | wszystkie ustawienia z opisem |
| `DEPLOY.md` | wdrożenie, kopie zapasowe, odtwarzanie, alarmy |

## Uruchomienie lokalnie

```bash
cd api
npm ci
mkdir data            # tylko za pierwszym razem
npm run migrate
npm run dev           # http://localhost:3000
```

Lokalnie nic nie trzeba ustawiać. Plik `.env` czyta tylko Docker, więc zmienne podaje się w terminalu, np.
`ALLOWED_ORIGINS=http://localhost:5173` dla strony uruchomionej lokalnie. Bez SMTP treść maili pojawia się w logu.

## Testy

```bash
npm run typecheck
npm test                                              # wszystkie
node --import tsx --test test/limits.test.ts          # jeden plik
TEST_LOG=1 npm test                                   # z logami API
```

Testy wysyłają żądania do prawdziwego API z tymczasową bazą. GitHub uruchamia je przy każdym pushu i pull requeście.

## Zmiana w bazie

Zmień `api/src/db/schema.ts`, uruchom `npm run generate` i przeczytaj powstały plik w `api/drizzle/`. Migracja działa na
serwerze, zanim wystartuje nowe API, więc stare musi umieć na niej pracować: najpierw dodajemy, usuwamy w następnym wdrożeniu.

## Wdrożenie

Na serwerze repozytorium jest w `/opt/mobilens`. Kolejność kroków: [DEPLOY.md](DEPLOY.md).
