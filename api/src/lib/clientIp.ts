import { BlockList, isIP } from "node:net";
import type { Context } from "hono";

// Internal network addresses (local work, a proxy): everyone would look like one person.
// Then it is better not to limit by address than to block everyone at once.
const internal = new BlockList();
internal.addSubnet("10.0.0.0", 8, "ipv4");
internal.addSubnet("172.16.0.0", 12, "ipv4");
internal.addSubnet("192.168.0.0", 16, "ipv4");
internal.addSubnet("127.0.0.0", 8, "ipv4");
internal.addSubnet("169.254.0.0", 16, "ipv4");
internal.addAddress("::", "ipv6"); // ::1 after shortening to /64; the whole ::/64 subnet would also cover IPv4 addresses
internal.addSubnet("fc00::", 7, "ipv6");
internal.addSubnet("fe80::", 10, "ipv6");

/** The eight groups of an IPv6 address (without the "::" shorthand); the address must be valid. */
function expandIPv6(ip: string): number[] {
  // ending in IPv4 notation ("::ffff:1.2.3.4") -> two hexadecimal groups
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
 * The address in the form used by counters: IPv4 unchanged, IPv6 as its first 64 bits (one home connection
 * has more addresses than can be counted). null = this is not an address.
 */
export function normalizeIp(raw: string): string | null {
  const ip = raw.trim().replace(/%.*$/, "");
  const kind = isIP(ip);
  if (kind === 4) return ip;
  if (kind !== 6) return null;
  const g = expandIPv6(ip);
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return `${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`; // IPv4 written as IPv6
  }
  return `${g.slice(0, 4).map((x) => x.toString(16)).join(":")}::/64`;
}

let warned = false;

/**
 * The client's address from the CF-Connecting-IP header, which Cloudflare always sets, so the client can't fake it.
 * The only place that reads an address from headers. null = unknown (no header, or an internal network address).
 */
export function clientIp(c: Context<any, any, any>): string | null {
  const raw = c.req.header("cf-connecting-ip");
  const ip = raw ? normalizeIp(raw) : null;
  const usable = ip !== null && !internal.check(ip.replace("/64", ""), ip.includes(":") ? "ipv6" : "ipv4");
  if (usable) return ip;
  if (!warned && process.env["NODE_ENV"] === "production") {
    warned = true;
    console.warn(`[limits] no usable client address (CF-Connecting-IP: ${raw ?? "missing"}) - limits per address are not applied to such requests.`);
  }
  return null;
}
