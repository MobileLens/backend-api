/**
 * Removes the "noise" of 32-bit floating-point numbers (Android sends Float): 2.4000000953674316 -> 2.4,
 * 6.1315422058105469 -> 6.13154. Keeps 6 significant digits, so small values stay exact too
 * (exposure time 1/8000 s = 0.000125 stays 0.000125), and integers don't change.
 */
export function tidyNumber(n: number): number {
  return Number.isFinite(n) ? Number(n.toPrecision(6)) : n;
}

export function tidyNullable(n: number | null): number | null {
  return n === null ? null : tidyNumber(n);
}
