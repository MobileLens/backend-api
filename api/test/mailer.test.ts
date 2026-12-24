import { test } from "node:test";
import assert from "node:assert/strict";
import { buildMail } from "../src/lib/mailer.js";

const URL_ = "https://api.mobilens.tech/api/auth/verify-email?token=abc&callbackURL=https%3A%2F%2Fmobilens.tech";
const mail = (name = "Żaneta") => buildMail({
  name,
  subject: { pl: "Potwierdź adres", en: "Confirm your address" },
  intro: { pl: "Kliknij poniżej.", en: "Click below." },
  cta: { pl: "Potwierdź", en: "Confirm" },
  footer: { pl: "To nie Ty? Zignoruj.", en: "Not you? Ignore it." },
  url: URL_,
});
const count = (s: string, part: string) => s.split(part).length - 1;

test("the HTML is a whole document with the brand and both languages marked", () => {
  const { html } = mail();
  assert.match(html, /^<!doctype html>/i);
  assert.match(html, /<meta charset="utf-8">/);
  assert.match(html, /<td class="text" style="[^"]*font:600[^"]*"><img [^>]*alt="Mobilens"/); // styled alt text, because many clients block images
  for (const lang of ["pl", "en"]) assert.match(html, new RegExp(`<td lang="${lang}"`));
  for (const s of ["Potwierdź adres", "Confirm your address", "Cześć Żaneta", "Hi Żaneta", "Kliknij poniżej.", "Click below.", "To nie Ty? Zignoruj.", "Not you? Ignore it."]) {
    assert.ok(html.includes(s), s);
  }
});

test("both buttons lead to the link, which is also written out for when a button doesn't work", () => {
  const { html } = mail();
  const escaped = URL_.replaceAll("&", "&amp;");
  assert.equal(count(html, `href="${escaped}"`), 3);
  assert.ok(html.includes(`>${escaped}</a>`));
  assert.ok(!html.includes(URL_));
});

test("a name can't add HTML", () => {
  const { html } = mail(`<img src="https://evil.example/x">`);
  assert.ok(!html.includes(`<img src="https://evil.example`));
  assert.ok(html.includes("&lt;img src=&quot;https://evil.example/x&quot;&gt;"));
});

test("images come only from the website", () => {
  const sources = [...mail().html.matchAll(/<img[^>]* src="([^"]*)"/g)].map((m) => m[1]!);
  assert.ok(sources.length > 0);
  for (const src of sources) assert.ok(src.startsWith("https://mobilens.tech/"), src);
});

test("the subject and the plain text have both languages and the bare link", () => {
  const { subject, text } = mail();
  assert.equal(subject, "Potwierdź adres / Confirm your address");
  assert.equal(count(text, URL_), 2);
  assert.ok(!/<[a-z]/i.test(text));
});
