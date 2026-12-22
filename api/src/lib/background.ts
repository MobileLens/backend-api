import { waitUntil } from "cloudflare:workers";

/** Praca po wysłaniu odpowiedzi. Bez tego Worker może zostać zatrzymany, zanim się skończy. */
export function inBackground(label: string, work: Promise<unknown>): void {
  waitUntil(work.catch((err: unknown) => console.error(`[${label}] failed:`, err)));
}
