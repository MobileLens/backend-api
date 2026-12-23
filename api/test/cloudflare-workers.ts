// Replaces the "cloudflare:workers" module in tests. startApi() in helpers.ts puts the resources into env.

export const env: Record<string, unknown> = {};

const pending = new Set<Promise<unknown>>();
export function waitUntil(work: Promise<unknown>): void {
  pending.add(work);
  void work.finally(() => pending.delete(work));
}
/** Waits for background work, which in a Worker finishes after the response has been sent. */
export async function backgroundDone(): Promise<void> {
  while (pending.size > 0) await Promise.all(pending);
}

export class WorkflowEntrypoint {
  constructor(protected ctx: unknown, protected env: unknown) {}
}
