import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { langOf, localize } from "./i18n.js";

/**
 * Uniform error format: { error: "<message>", code: "<FIXED_CODE>", ...extra }.
 * The message is in English or Polish, depending on Accept-Language (or ?lang=pl|en);
 * a client can also translate it itself by `code`.
 * `extra` (e.g. { field: "aperture" }) goes into the answer and into the template of the Polish message.
 */
export function fail(
  c: Context<any, any, any>,
  status: ContentfulStatusCode,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
) {
  return c.json({ error: localize(langOf(c), code, message, extra), code, ...extra }, status);
}
