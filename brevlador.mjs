#!/usr/bin/env node
/*
  Brevlådorna som flödet ska köra, som en lista för GitHub Actions (matrix). En brevlåda är en
  mapp brevlador/<namn>/ med brevlada.json och egna kunskap/, regler.md, mallar/ och
  signatur.txt. Secrets för den har ett eget prefix, till exempel UDC_IMAP_PASSWORD.

  Finns inga sådana mappar är repot självt en brevlåda ("standard", prefix MEJL), med
  inställningarna från variablerna, som tidigare.

    node brevlador.mjs              alla aktiva brevlådor
    node brevlador.mjs udc          bara en

  Skriver JSON till stdout, eller till GITHUB_OUTPUT som "lista" när den finns.
*/
import { readdir, readFile, appendFile } from "node:fs/promises";
import path from "node:path";

// Settings a brevlada.json may have, and the variable each falls back to for the standard mailbox.
const FIELDS = {
  fran: "MEJL_FRAN",
  uteslut: "MEJL_UTESLUT",
  max: "MEJL_MAX",
  utkastmapp: "MEJL_UTKASTMAPP",
  skickatmapp: "MEJL_SKICKATMAPP",
  egna: "MEJL_EGNA",
  rapport_svar: "MEJL_RAPPORT_SVAR",
  spara_dagar: "MEJL_SPARA_DAGAR",
  vektor: "MEJL_VEKTOR",
  cogwork_org: "COGWORK_ORG",
  cogwork_portal: "COGWORK_PORTAL",
};

export async function mailboxes({ root = ".", env = process.env, only = "" } = {}) {
  const dir = path.join(root, "brevlador");
  const names = (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  const list = [];
  for (const name of names) {
    const conf = JSON.parse((await readFile(path.join(dir, name, "brevlada.json"), "utf8").catch(() => "null")) ?? "null");
    if (!conf) continue;
    if (!/^[A-Z][A-Z0-9_]{1,30}$/.test(conf.prefix ?? "")) throw new Error(`brevlador/${name}: prefix ska vara VERSALER, siffror och _, till exempel ${name.toUpperCase()}`);
    const entry = { namn: name, dir: `brevlador/${name}`, prefix: conf.prefix, aktiv: conf.aktiv !== false };
    for (const f of Object.keys(FIELDS)) entry[f] = conf[f] == null ? "" : String(conf[f]);
    list.push(entry);
  }
  if (!list.length) {
    const entry = { namn: "standard", dir: ".", prefix: "MEJL", aktiv: true };
    for (const [f, v] of Object.entries(FIELDS)) entry[f] = env[v] ?? "";
    list.push(entry);
  }
  return list.filter((b) => (only ? b.namn === only : b.aktiv));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const list = await mailboxes({ only: process.argv[2] || process.env.BREVLADA || "" });
  if (!list.length) {
    console.error("Ingen brevlåda att köra.");
    process.exit(1);
  }
  const json = JSON.stringify(list);
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `lista=${json}\n`);
  console.log(list.map((b) => `${b.namn} (${b.dir}, prefix ${b.prefix})`).join("\n"));
}
