/*
  Det agenten vet om verksamheten, som text till modellen: alla Markdown-filer i kunskap/
  (utom README.md), i namnordning, och reglerna i regler.md. Läses från repot vid varje
  körning, så en ändrad fil gäller från nästa körning.

  Mallar: Markdown-filer i mallar/, en per ämne. Passar en mall frågan använder agenten den.

  Källor på webben: kallor.txt, en adress per rad (# är kommentar). Varje sida hämtas vid varje
  körning, helst som Markdown eller text (llms.txt, /sida.md), och läggs till kunskapen med
  adressen. Går en sida inte att hämta fortsätter körningen utan den.

  Miljö (valfritt, mest för test): MEJL_KUNSKAP (mappen), MEJL_REGLER (regelfilen),
  MEJL_MALLAR (mallmappen), MEJL_KALLOR (källfilen), MEJL_NAMN (verksamhetens namn; annars
  första rubriken i kunskapen).
*/
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { courses, coursesText } from "./cogwork.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const read = (file) => readFile(file, "utf8").catch(() => "");

/** The knowledge files, as { fil, text }, in name order. */
export async function knowledgeFiles(dir) {
  const names = (await readdir(dir).catch(() => [])).filter((n) => n.endsWith(".md") && n.toLowerCase() !== "readme.md").sort();
  const out = [];
  for (const n of names) {
    const text = (await read(path.join(dir, n))).trim();
    if (text) out.push({ fil: n, text });
  }
  return out;
}

const MAX_PAGE = 60_000;
const MAX_ALL = 200_000;

/** Readable text from a fetched page: Markdown and text as they are, HTML without tags. */
export function pageText(body, type = "") {
  if (!/html/i.test(type) && !/^\s*<(!doctype|html)/i.test(body)) return body.trim();
  return body
    .replace(/<(script|style|nav|footer|header|svg|noscript)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<(br|\/p|\/h\d|\/li|\/tr|\/div)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n\s*/g, "\n\n")
    .trim();
}

/** The pages in the sources file, as { url, text } or { url, fel }. */
export async function webSources(file, { fetchImpl = fetch, timeout = 15_000 } = {}) {
  const urls = (await read(file)).split("\n").map((l) => l.trim()).filter((l) => /^https?:\/\//.test(l));
  const out = [];
  let total = 0;
  for (const url of urls) {
    try {
      const res = await fetchImpl(url, { headers: { Accept: "text/markdown, text/plain;q=0.9, text/html;q=0.8" }, signal: AbortSignal.timeout(timeout) });
      if (!res.ok) throw new Error(`svarade ${res.status}`);
      const text = pageText(await res.text(), res.headers?.get?.("content-type") ?? "").slice(0, Math.min(MAX_PAGE, MAX_ALL - total));
      if (!text) continue;
      total += text.length;
      out.push({ url, text });
    } catch (e) {
      out.push({ url, fel: e.message });
    }
  }
  return out;
}

/** The name of the business: MEJL_NAMN, or the first heading in the knowledge. */
export async function businessName(env = process.env, files) {
  files ??= await knowledgeFiles(env.MEJL_KUNSKAP || path.join(ROOT, "kunskap"));
  return env.MEJL_NAMN || (files.map((f) => f.text.match(/^#\s+(.+)$/m)?.[1]).find(Boolean) ?? "");
}

/** { namn, text }: everything the model may state as fact, apart from earlier answers. */
export async function knowledge(env = process.env, { fetchImpl = fetch, log } = {}) {
  const files = await knowledgeFiles(env.MEJL_KUNSKAP || path.join(ROOT, "kunskap"));
  const web = await webSources(env.MEJL_KALLOR || path.join(ROOT, "kallor.txt"), { fetchImpl });
  const pages = web.filter((w) => w.text);
  // The course list from CogWork, when the organisation is set.
  if (env.COGWORK_ORG) {
    const portal = env.COGWORK_PORTAL || "dans.se";
    try {
      const list = await courses(env, { fetchImpl, log });
      pages.push({ kurser: true, text: coursesText(list, { portal }) });
      web.push({ url: `${portal} (${list.length} kurser)` });
    } catch (e) {
      web.push({ url: portal, fel: e.message });
      pages.push({ kurser: true, text: `# Kurser just nu\n\nKurslistan från ${portal} gick inte att hämta. Du vet alltså inte vilka kurser som går att boka, priser, tider eller lediga platser i dag. Lita inte på gamla svar om det: ställ en [[FRÅGA: ...]].` });
    }
  }
  const rules = (await read(env.MEJL_REGLER || path.join(ROOT, "regler.md"))).trim();
  const templates = await knowledgeFiles(env.MEJL_MALLAR || path.join(ROOT, "mallar"));
  return {
    namn: await businessName(env, files),
    regler: rules,
    kallor: web.map((w) => ({ url: w.url, ok: !w.fel, fel: w.fel })),
    text: [
      ...files.map((f) => f.text),
      ...pages.filter((p) => p.kurser).map((p) => p.text),
      pages.some((p) => !p.kurser) && `# Från webbplatsen\n\nHämtat nu från verksamhetens egna sidor. Det som står här gäller.\n\n${pages.filter((p) => !p.kurser).map((p) => `<sida url="${p.url}">\n${p.text}\n</sida>`).join("\n\n")}`,
      rules && `# Regler från verksamheten\n${rules}`,
      templates.length && `# Mallar\n\nFärdiga svar för vanliga ämnen. Passar en mall frågan: använd mallens text, med samma ord, och anpassa bara hälsning, namn och det som skiljer just den här frågan.\n\n${templates.map((t) => `<mall fil="${t.fil}">\n${t.text}\n</mall>`).join("\n\n")}`,
    ].filter(Boolean).join("\n\n"),
  };
}
