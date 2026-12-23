# iOS: ekwiwalent obiektywu bez wymiarów matrycy

**Wyślij obie ogniskowe w mm, nie ich iloraz.** Brak wymiarów matrycy w AVFoundation nie blokuje zgłoszenia. Backend obliczy mnożnik i ekwiwalent przysłony. Włączenie nowych zapisów wymaga migracji D1 `0018` i nowego Workera.

## Zgłoszenie obiektywu

`POST /api/cameras` z tokenem użytkownika. Przykład dla jednego fizycznego obiektywu (podmień `smartphoneId`):

```json
{
  "smartphoneId": "example-phone",
  "type": "wide",
  "facing": "back",
  "focalLengthMm": 6.86,
  "aperture": 1.78,
  "equivalentFocalLengthMm": 24,
  "equivalentFocalLengthSource": "exif"
}
```

- `manufacturer`: specyfikacja producenta dla tego modułu i bazowego kąta widzenia. Jeśli ją znasz, użyj jej w pierwszej kolejności.
- `exif`: z **tego samego oryginalnego zdjęcia** odczytaj przez Image I/O `kCGImagePropertyExifFocalLength` → `focalLengthMm` i `kCGImagePropertyExifFocalLenIn35mmFilm` → `equivalentFocalLengthMm`. Obie wartości muszą być dodatnie, a ich iloraz (ekwiwalent / fizyczna) w zakresie 1–20.
- Użyj zdjęcia 4:3 bez zoomu cyfrowego, z potwierdzonym fizycznym modułem i bazowym kadrem. Samo 4:3, etykieta „1×” ani brak tagu zoomu tego nie gwarantują. Nie traktuj opcjonalnych kadrów 28/35 mm z modułu 24 mm jako osobnych obiektywów. Przy zoomie optycznym para dotyczy krótkiego końca zakresu.
- Jeśli nie da się tego potwierdzić, pomiń oba pola `equivalentFocalLength…`. Nie wysyłaj `unknown` ani własnego oszacowania. API ignoruje `cropFactor` i `cropFactorReported` przy zapisie. Nie odtwarzaj wymiarów matrycy z ogniskowych. Potwierdzone `sensorWidthMm` i `sensorHeightMm` możesz przesłać niezależnie, zawsze razem.

## Odczyt i UI

W `Decodable` dodaj opcjonalne pola z [przykładu Swift](IOS_CAMERA_MODEL.md#1-decode-old-and-new-cameras). Nie koduj całej odpowiedzi jako zgłoszenia: pole `equivalentFocalLengthMm` w odpowiedzi może być oszacowaniem.

- Dla przykładu wyżej `equivalenceMultiplier = 24 / 6.86`, `equivalentAperture = 1.78 × (24 / 6.86)`. Pokaż **24 mm, f/6,23** bez `≈`. Zaokrąglaj tylko do wyświetlenia. To porównanie głębi ostrości; ekspozycja nadal jest przy f/1,78.
- `equivalenceIsApproximate == true` → dodaj `≈` do obu ekwiwalentów. Tylko wtedy źródłem jest geometria: `sensor_dimensions` albo `sensor_estimate`. Dodanie wymiarów 9,6 × 7,2 mm do przykładu **nie zmienia** 24 mm.
- `equivalentFocalLengthSource == "unknown"` i wartości `null` → `—`. Nie podstawiaj mnożnika 1. Dla zakresów użyj `equivalentFocalLengthMaxMm` i `equivalentApertureNarrow`, jeśli są dostępne.
- Przy scalaniu zgłoszeń obowiązuje kolejność `moderator` → `manufacturer` → `exif`. Moderator w `PATCH /api/cameras/:id` może wysłać samą poprawioną wartość `equivalentFocalLengthMm`. Pominięcie pola zachowuje wartość; jawne `null` (`encodeNil(forKey:)`) usuwa ją i przywraca oszacowanie lub brak danych.

## Zdjęcie to nie specyfikacja

W `POST /api/upload/photo/upload` nadal używaj `exifFocalLength` i `exifFocalLength35mm` dla konkretnego kadru. Zdjęcie z tagiem 48 mm i zoomem 2× pokazuj jako **48 mm**, nie 96 mm. Upload nie zmienia obiektywu 24 mm w katalogu.

[Pełny kontrakt API, sekcja 21](MOBILENS_API_FOR_FRONTEND.md#21-camera-geometry-and-modes) · [iOS: odczyt EXIF](IOS_CAMERA_MODEL.md#3-read-exif-before-editing-or-re-encoding)
