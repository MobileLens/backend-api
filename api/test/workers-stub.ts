import { registerHooks } from "node:module";

// Loaded before the tests (npm test): outside a Worker the "cloudflare:workers" module doesn't exist, so we provide our own.
const stub = new URL("./cloudflare-workers.ts", import.meta.url).href;
registerHooks({
  resolve: (specifier, context, next) => (specifier === "cloudflare:workers" ? { url: stub, shortCircuit: true } : next(specifier, context)),
});
