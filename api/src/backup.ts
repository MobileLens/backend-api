import { WorkflowEntrypoint, type WorkflowStep } from "cloudflare:workers";

/** Pole `result` odpowiedzi; adres pliku jest w nim jeszcze poziom niżej i pojawia się dopiero po zakończeniu eksportu. */
type ExportStatus = { status?: "complete" | "error"; error?: string; at_bookmark?: string; result?: { signed_url?: string } };

/**
 * Nocna kopia bazy do osobnego zasobnika R2 (BACKUPS; reguła R2 usuwa kopie po 28 dniach). D1 pozwala też cofnąć bazę
 * do dowolnej minuty z ostatnich 30 dni (Time Travel), ale tylko dopóki baza istnieje - ta kopia przetrwa jej skasowanie.
 * Bez D1_REST_API_TOKEN kopia się nie uda, a błąd widać w panelu Workflows. Odtwarzanie: DEPLOY.md.
 */
export class DatabaseBackup extends WorkflowEntrypoint<Cloudflare.Env> {
  override async run(_event: unknown, step: WorkflowStep): Promise<void> {
    const { ACCOUNT_ID, DATABASE_ID, D1_REST_API_TOKEN } = process.env;
    if (!D1_REST_API_TOKEN) throw new Error("D1_REST_API_TOKEN is not set");

    const ask = async (body: object): Promise<ExportStatus> => {
      const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/d1/database/${DATABASE_ID}/export`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${D1_REST_API_TOKEN}` },
        body: JSON.stringify(body),
      });
      const { result } = await res.json<{ result?: ExportStatus }>();
      if (!res.ok || !result) throw new Error(`D1 export answered ${res.status}`);
      if (result.status === "error") throw new Error(`D1 export failed: ${result.error}`);
      return result;
    };

    const bookmark = await step.do("start the export", async () => {
      const { at_bookmark } = await ask({ output_format: "polling" });
      if (!at_bookmark) throw new Error("no bookmark in the answer");
      return at_bookmark;
    });

    // brak adresu = eksport jeszcze trwa, więc krok się powtarza
    await step.do("save the dump", { retries: { limit: 20, delay: "15 seconds", backoff: "constant" }, timeout: "10 minutes" }, async () => {
      const signedUrl = (await ask({ output_format: "polling", current_bookmark: bookmark })).result?.signed_url;
      if (!signedUrl) throw new Error("the export is not ready yet");
      const dump = await fetch(signedUrl);
      if (!dump.ok || !dump.body) throw new Error(`the dump answered ${dump.status}`);
      await this.env.BACKUPS.put(`d1/${new Date().toISOString().slice(0, 10)}.sql`, dump.body);
    });
  }
}
