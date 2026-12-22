/** Nazwa do zapisania: bez niewidocznych i sterujących znaków, pojedyncze spacje, znaki pełnej szerokości jako zwykłe. */
export const cleanName = (s: string) =>
  s.normalize("NFKC").replace(/\p{Cf}/gu, "").replace(/\s+/g, " ").replace(/\p{C}/gu, "").trim();

/** Najdłuższa nazwa przed czyszczeniem (cleanName skraca niewidoczne znaki i spacje); sprawdzać przed cleanName. */
export const RAW_NAME_MAX = 512;

/** Klucz do porównywania nazw marek (kolumna brand.name_key): dodatkowo bez wielkości liter, także polskich. */
export const brandKey = (s: string) => cleanName(s).toLowerCase();
