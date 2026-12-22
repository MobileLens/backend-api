// Wszystkie limity w jednym miejscu. To wartości startowe - gdy w logu widać "[limits]" u zwykłych użytkowników, podnieś je tutaj.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const GB = 1024 ** 3;

export type Rule = { max: number; windowMs: number };

/** Na adres IP (IPv6: na sieć /64), licznik w pamięci. */
export const PER_ADDRESS = {
  api:           { max: 600,  windowMs: MINUTE },  // wszystko pod /api razem (bez podpisanych linków do plików)
  signedMedia:   { max: 3000, windowMs: MINUTE },  // /api/media/private - panel moderatora wczytuje setki miniatur naraz
  catalogue:     { max: 300,  windowMs: MINUTE },  // listy, wyszukiwanie i strony telefonów; nie obniżać: arkusz filtrów iOS pobiera cały katalog po 50
  cameraFilters: { max: 60,   windowMs: MINUTE },  // wyszukiwanie z filtrami aparatu (najdroższe zapytania)
  counters:      { max: 60,   windowMs: MINUTE },  // liczenie wyświetleń i wizyt
  signUp:        { max: 20,   windowMs: HOUR },
} as const satisfies Record<string, Rule>;

/** Na użytkownika, licznik w pamięci. */
export const PER_USER = {
  comments: { max: 5,  windowMs: MINUTE },
  writes:   { max: 60, windowMs: MINUTE },         // polubienia, zgłoszenia i edycje razem
  // osobno i wyżej: aplikacja Android usuwa zaznaczone ulubione i cofa to po jednym żądaniu na telefon
  favorites: { max: 300, windowMs: MINUTE },
} as const satisfies Record<string, Rule>;

/** Na użytkownika i dobę (UTC), licznik w bazie (daily_usage), więc wdrożenie go nie zeruje. */
export const PER_DAY = {
  upload:      { max: 100, maxBytes: 2 * GB },
  review:      { max: 10 },
  comment:     { max: 100 },
  camera:      { max: 30 },
  build_model: { max: 5 },                         // nowe kody modelu dopisywane do istniejących telefonów
  brand:       { max: 2 },
} as const satisfies Record<string, { max: number; maxBytes?: number }>;

/** Nowe marki na dobę od wszystkich zwykłych użytkowników razem (wspólna pula). */
export const NEW_BRANDS_PER_DAY_ALL = 20;

/** Nowe telefony na 24 h dla kont poniżej moderatora. */
export const NEW_PHONES_PER_DAY = 10;

/** Moderatorzy i administratorzy mają limity na użytkownika tyle razy większe. */
export const STAFF_MULTIPLIER = 10;

/** Złe hasła do jednego adresu e-mail, po których logowanie jest wstrzymane do końca okna. */
export const SIGN_IN_FAILURES: Rule = { max: 10, windowMs: 15 * MINUTE };

/** Maile z resetem hasła i (osobno) z potwierdzeniem na jeden adres. */
export const MAILS_PER_ADDRESS: Rule = { max: 3, windowMs: HOUR };

/** Treść żądania poza /api/upload. */
export const MAX_BODY_BYTES = 1024 * 1024;

/** Poniżej tylu wolnych bajtów na dysku wysyłanie plików jest wstrzymane (503 UPLOADS_PAUSED). */
const minFreeDiskGb = Number(process.env["MIN_FREE_DISK_GB"]?.trim() || 5); // puste albo błędne = 5, wyłącza dopiero jawne 0
export const MIN_FREE_DISK_BYTES = (Number.isFinite(minFreeDiskGb) ? minFreeDiskGb : 5) * GB;
