import { env } from "cloudflare:workers";

// "Nazwa <adres>" albo sam adres. Domena musi być dodana w Cloudflare Email Sending.
const FROM = process.env["MAIL_FROM"] || "Mobilens <no-reply@mobilens.tech>";
const parts = /^(.+?)\s*<(.+)>$/.exec(FROM);
const from = parts ? { name: parts[1]!, email: parts[2]! } : FROM;

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
}

/** Bez zasobu EMAIL (praca lokalna, testy) treść maila trafia tylko do logu. */
export async function sendMail(opts: { to: string; subject: string; text: string; html: string }): Promise<void> {
  if (!env.EMAIL) {
    console.log(`[mailer] (no EMAIL binding) to: ${opts.to} | ${opts.subject}\n${opts.text}`);
    return;
  }
  await env.EMAIL.send({ from, ...opts });
}

type Bilingual = { pl: string; en: string };

/** Mail dwujęzyczny (PL + EN) z jednym linkiem akcji. */
export function buildMail(o: {
  name: string;
  subject: Bilingual;
  intro: Bilingual;
  cta: Bilingual;
  footer: Bilingual;
  url: string;
}) {
  const subject = `${o.subject.pl} / ${o.subject.en}`;

  const text = [
    `Cześć ${o.name},`, o.intro.pl, `${o.cta.pl}: ${o.url}`, o.footer.pl,
    "---",
    `Hi ${o.name},`, o.intro.en, `${o.cta.en}: ${o.url}`, o.footer.en,
  ].join("\n\n");

  const block = (greeting: string, b: { intro: string; cta: string; footer: string }) =>
    `<p>${greeting} ${escapeHtml(o.name)},</p>` +
    `<p>${escapeHtml(b.intro)}</p>` +
    `<p><a href="${escapeHtml(o.url)}">${escapeHtml(b.cta)}</a></p>` +
    `<p>${escapeHtml(b.footer)}</p>`;

  const html =
    block("Cześć", { intro: o.intro.pl, cta: o.cta.pl, footer: o.footer.pl }) +
    "<hr>" +
    block("Hi", { intro: o.intro.en, cta: o.cta.en, footer: o.footer.en });

  return { subject, text, html };
}
