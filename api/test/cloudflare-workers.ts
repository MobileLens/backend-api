// Zastępuje moduł "cloudflare:workers" w testach. Zasoby wkłada do env startApi() z helpers.ts.

export const env: Record<string, unknown> = {};

const pending = new Set<Promise<unknown>>();
export function waitUntil(work: Promise<unknown>): void {
  pending.add(work);
  void work.finally(() => pending.delete(work));
}
/** Czeka na pracę w tle, która w Workerze kończy się po wysłaniu odpowiedzi. */
export async function backgroundDone(): Promise<void> {
  while (pending.size > 0) await Promise.all(pending);
}

export class WorkflowEntrypoint {
  constructor(protected ctx: unknown, protected env: unknown) {}
}
