// Wszystkie limity w jednym miejscu. To wartości startowe - gdy w logu widać "[limits]" u zwykłych użytkowników, podnieś je tutaj.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const GB = 1024 ** 3;

export type Rule = { max: number; windowMs: number };

/** Na adres IP (IPv6: na sieć /64) i minutę. Liczy je Cloudflare; te wartości czyta cloudflare.config.ts. */
export const PER_ADDRESS = {
  api:           600,   // wszystko pod /api razem (bez podpisanych linków do plików)
  signedMedia:   3000,  // /api/media/private - panel moderatora wczytuje setki miniatur naraz
  catalogue:     300,   // listy, wyszukiwanie i strony telefonów; nie obniżać: arkusz filtrów iOS pobiera cały katalog po 50
  cameraFilters: 60,    // wyszukiwanie z filtrami aparatu (najdroższe zapytania)
  counters:      60,    // liczenie wyświetleń i wizyt
} as const;
export type AddressLimit = keyof typeof PER_ADDRESS;

/** Rejestracje z jednego adresu, licznik w D1. */
export const SIGN_UPS_PER_ADDRESS: Rule = { max: 20, windowMs: HOUR };

/** Na użytkownika i minutę. Liczy je Cloudflare jak wyżej. */
export const PER_USER = {
  comments: 5,
  writes:   60, // polubienia, zgłoszenia i edycje razem
  // osobno i wyżej: aplikacja Android usuwa zaznaczone ulubione i cofa to po jednym żądaniu na telefon
  favorites: 300,
} as const;
export type UserLimit = keyof typeof PER_USER;

/** Wyświetlenie telefonu i wizyta liczą się raz na tyle czasu dla jednego adresu. */
export const COUNTED_ONCE: Rule = { max: 1, windowMs: 30 * MINUTE };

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

