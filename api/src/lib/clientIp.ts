import { BlockList, isIP } from "node:net";
import type { Context } from "hono";

// Adresy sieci wewnętrznej: jeśli taki przychodzi od Caddy, to Docker ukrył prawdziwy adres i wszyscy
// wyglądaliby jak jedna osoba. Lepiej wtedy nie limitować po adresie niż zablokować wszystkich naraz.
const internal = new BlockList();
internal.addSubnet("10.0.0.0", 8, "ipv4");
internal.addSubnet("172.16.0.0", 12, "ipv4");
internal.addSubnet("192.168.0.0", 16, "ipv4");
internal.addSubnet("127.0.0.0", 8, "ipv4");
internal.addSubnet("169.254.0.0", 16, "ipv4");
internal.addAddress("::", "ipv6"); // ::1 po skróceniu do /64; cała podsieć ::/64 objęłaby też adresy IPv4
internal.addSubnet("fc00::", 7, "ipv6");
internal.addSubnet("fe80::", 10, "ipv6");

/** Osiem grup adresu IPv6 (bez skrótu "::"); adres musi być poprawny. */
function expandIPv6(ip: string): number[] {
  // końcówka w zapisie IPv4 ("::ffff:1.2.3.4") -> dwie grupy szesnastkowe
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip);
  const text = v4
    ? ip.slice(0, v4.index) + ((+v4[1]! << 8) | +v4[2]!).toString(16) + ":" + ((+v4[3]! << 8) | +v4[4]!).toString(16)
    : ip;
  const [head = "", tail] = text.split("::");
  const groups = (s: string) => (s ? s.split(":").map((g) => parseInt(g, 16)) : []);
  const a = groups(head);
  if (tail === undefined) return a;
  const b = groups(tail);
  return [...a, ...Array<number>(8 - a.length - b.length).fill(0), ...b];
}

/**
 * Adres w postaci używanej w licznikach: IPv4 bez zmian, IPv6 jako pierwsze 64 bity (jedno łącze domowe
 * ma więcej adresów, niż da się policzyć). null = to nie jest adres.
 */
export function normalizeIp(raw: string): string | null {
  const ip = raw.trim().replace(/%.*$/, "");
  const kind = isIP(ip);
  if (kind === 4) return ip;
  if (kind !== 6) return null;
  const g = expandIPv6(ip);
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return `${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`; // IPv4 zapisany jako IPv6
  }
  return `${g.slice(0, 4).map((x) => x.toString(16)).join(":")}::/64`;
}

let warned = false;

/**
 * Adres klienta z nagłówka X-Real-IP, który zawsze nadpisuje Caddy (infra/Caddyfile) - klient nie może go podrobić.
 * Jedyne miejsce, które czyta adres z nagłówków. null = nieznany (brak nagłówka albo adres sieci wewnętrznej).
 */
export function clientIp(c: Context<any, any, any>): string | null {
  const raw = c.req.header("x-real-ip");
  const ip = raw ? normalizeIp(raw) : null;
  const usable = ip !== null && !internal.check(ip.replace("/64", ""), ip.includes(":") ? "ipv6" : "ipv4");
  if (usable) return ip;
  if (!warned && process.env["NODE_ENV"] === "production") {
    warned = true;
    console.warn(`[limits] no usable client address (X-Real-IP: ${raw ?? "missing"}) - limits per address are not applied to such requests. Check the Caddyfile and Docker networking.`);
  }
  return null;
}
