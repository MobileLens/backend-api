import { registerHooks } from "node:module";

// Wczytywany przed testami (npm test): poza Workerem moduł "cloudflare:workers" nie istnieje, więc podstawiamy własny.
const stub = new URL("./cloudflare-workers.ts", import.meta.url).href;
registerHooks({
  resolve: (specifier, context, next) => (specifier === "cloudflare:workers" ? { url: stub, shortCircuit: true } : next(specifier, context)),
});
