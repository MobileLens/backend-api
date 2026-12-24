import { env } from "cloudflare:workers";

// "Name <address>" or just the address. The domain must be added in Cloudflare Email Sending.
const FROM = process.env["MAIL_FROM"] || "Mobilens <no-reply@mobilens.tech>";
const parts = /^(.+?)\s*<(.+)>$/.exec(FROM);
const from = parts ? { name: parts[1]!, email: parts[2]! } : FROM;

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
}

/** Without the EMAIL resource (local work, tests) the e-mail's text only goes to the log. */
export async function sendMail(opts: { to: string; subject: string; text: string; html: string }): Promise<void> {
  if (!env.EMAIL) {
    console.log(`[mailer] (no EMAIL binding) to: ${opts.to} | ${opts.subject}\n${opts.text}`);
    return;
  }
  await env.EMAIL.send({ from, ...opts });
}

type Bilingual = { pl: string; en: string };

// The website's look (frontend-web/src/styles/theme.css). Tables and inline styles, because Outlook and Gmail ignore much of CSS.
const FONT = "Inter,-apple-system,'Segoe UI',Roboto,Arial,sans-serif";
// A PNG, because e-mail clients don't show SVG. The logo sits on its own dark tile, so it stays readable however a client
// recolours the e-mail in dark mode. The file comes from brand-assets/web and is served by the website.
const LOGO = "https://mobilens.tech/email-logo.png";
const DARK = `@media (prefers-color-scheme:dark){
.page{background-color:#0a0a0a!important}
.card{background-color:#111111!important;border-color:#333333!important}
.text{color:#f2f2f2!important}
.soft{color:#c8c8c8!important}
.line{background-color:#333333!important}
.button{background-color:#f2f2f2!important}
.button-text{color:#0a0a0a!important}
}`;

/** A bilingual e-mail (PL + EN) with one action link. */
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

  const url = escapeHtml(o.url);
  const section = (lang: keyof Bilingual, greeting: string) => `
<tr><td lang="${lang}" class="text" style="padding:32px;color:#111111;font:16px/24px ${FONT};word-break:break-word">
<h1 style="margin:0 0 16px;font:600 22px/28px ${FONT}">${escapeHtml(o.subject[lang])}</h1>
<p style="margin:0 0 8px">${greeting} ${escapeHtml(o.name)},</p>
<p style="margin:0 0 24px">${escapeHtml(o.intro[lang])}</p>
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td class="button" bgcolor="#111111" style="border-radius:8px">
<a href="${url}" class="button-text" style="display:inline-block;padding:14px 24px;color:#ffffff;font:600 16px/20px ${FONT};text-decoration:none">${escapeHtml(o.cta[lang])}</a>
</td></tr></table>
<p class="soft" style="margin:24px 0 0;color:#474747;font-size:14px;line-height:20px">${escapeHtml(o.footer[lang])}</p>
</td></tr>`;

  const html = `<!doctype html>
<html lang="pl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${escapeHtml(subject)}</title>
<style>${DARK}</style>
</head>
<body class="page" style="margin:0;padding:0;background-color:#f2f2f2">
<div style="display:none;max-height:0;overflow:hidden">${escapeHtml(`${o.intro.pl} / ${o.intro.en}`)}</div>
<table role="presentation" class="page" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f2f2f2"><tr><td align="center" style="padding:32px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;text-align:left">
<tr><td class="text" style="padding:0 0 20px;color:#111111;font:600 20px/44px ${FONT}"><img src="${LOGO}" width="224" height="44" alt="Mobilens" style="display:block;border:0"></td></tr>
<tr><td class="card" bgcolor="#ffffff" style="border:1px solid #cdcdcd;border-radius:8px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${section("pl", "Cześć")}
<tr><td style="padding:0 32px"><div class="line" style="height:1px;background-color:#cdcdcd;font-size:0;line-height:0">&nbsp;</div></td></tr>${section("en", "Hi")}
</table></td></tr>
<tr><td class="soft" style="padding:20px 0 0;color:#474747;font:13px/20px ${FONT};word-break:break-all">
<span style="word-break:normal">Przycisk nie działa? Skopiuj ten link do przeglądarki. / <span lang="en">Button not working? Copy this link into your browser.</span></span><br>
<a href="${url}" class="soft" style="color:#474747">${url}</a>
</td></tr>
</table>
</td></tr></table>
</body>
</html>`;

  return { subject, text, html };
}
