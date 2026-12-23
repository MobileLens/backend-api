import { waitUntil } from "cloudflare:workers";

/** Work after the response has been sent. Without this the Worker may be stopped before it finishes. */
export function inBackground(label: string, work: Promise<unknown>): void {
  waitUntil(work.catch((err: unknown) => console.error(`[${label}] failed:`, err)));
}
