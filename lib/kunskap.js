/*
  Det agenten vet om verksamheten, som text till modellen: alla Markdown-filer i kunskap/
  (utom README.md), i namnordning, och reglerna i regler.md. Läses från repot vid varje
  körning, så en ändrad fil gäller från nästa körning.

  Mallar: Markdown-filer i mallar/, en per ämne. Passar en mall frågan använder agenten den.

  Miljö (valfritt, mest för test): MEJL_KUNSKAP (mappen), MEJL_REGLER (regelfilen),
  MEJL_MALLAR (mallmappen), MEJL_NAMN (verksamhetens namn; annars första rubriken i kunskapen).
*/
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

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

/** { namn, text }: everything the model may state as fact, apart from earlier answers. */
export async function knowledge(env = process.env) {
  const files = await knowledgeFiles(env.MEJL_KUNSKAP || path.join(ROOT, "kunskap"));
  const rules = (await read(env.MEJL_REGLER || path.join(ROOT, "regler.md"))).trim();
  const templates = await knowledgeFiles(env.MEJL_MALLAR || path.join(ROOT, "mallar"));
  const firstHeading = files.map((f) => f.text.match(/^#\s+(.+)$/m)?.[1]).find(Boolean) ?? "";
  return {
    namn: env.MEJL_NAMN || firstHeading,
    regler: rules,
    text: [
      ...files.map((f) => f.text),
      rules && `# Regler från verksamheten\n${rules}`,
      templates.length && `# Mallar\n\nFärdiga svar för vanliga ämnen. Passar en mall frågan: använd mallens text, med samma ord, och anpassa bara hälsning, namn och det som skiljer just den här frågan.\n\n${templates.map((t) => `<mall fil="${t.fil}">\n${t.text}\n</mall>`).join("\n\n")}`,
    ].filter(Boolean).join("\n\n"),
  };
}
