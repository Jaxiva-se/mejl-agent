#!/usr/bin/env node
/*
  Vakten: en gång om dagen kontrollerar den att utlösaren har startat körningar det senaste
  dygnet. Har den inte det (tokenen har gått ut eller tagits bort, workern är avstängd, Cloudflare
  är nere) läggs ett mejl i inkorgen som säger vad som ska göras. Körs av GitHubs eget schema,
  så den fungerar fast utlösaren inte gör det.

  Miljö: GITHUB_TOKEN (flödets egen, Actions: read), GITHUB_REPOSITORY, och brevlådan som för larm.mjs.
*/
import { alarm } from "./larm.mjs";

/** How many runs the trigger (or a person) started since `since`. */
export async function startedRuns({ env, since, fetchImpl = fetch }) {
  const api = env.GITHUB_API_URL || "https://api.github.com";
  const url = `${api}/repos/${env.GITHUB_REPOSITORY}/actions/workflows/mejl.yml/runs?event=workflow_dispatch&created=%3E%3D${since.toISOString()}&per_page=1`;
  const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: "application/vnd.github+json" } });
  if (!res.ok) throw new Error(`GitHub svarade ${res.status}`);
  return (await res.json()).total_count ?? 0;
}

export const VAKT_RADER = [
  "Utlösaren har inte startat någon körning av mejlagenten det senaste dygnet, så inga nya utkast skrivs.",
  "",
  "Det vanligaste skälet är att GitHub-tokenen har gått ut. Så här rättar du det:",
  "1. Skapa en ny token på GitHub: Settings, Developer settings, Fine-grained tokens. Bara det här repot, Actions: Read and write.",
  "2. Byt hemligheten GITHUB_TOKEN i Cloudflare: Workers & Pages, workern, Settings, Variables and Secrets.",
  "",
  "Kontrollera sedan på adminsidan att nya körningar kommer. Ingenting har skickats.",
];

export async function watch({ env = process.env, now = new Date(), fetchImpl = fetch, log = console.log, send = alarm } = {}) {
  const since = new Date(now.getTime() - 26 * 60 * 60 * 1000);
  const n = await startedRuns({ env, since, fetchImpl });
  if (n > 0) {
    log(`Utlösaren har startat ${n === 1 ? "en körning" : "körningar"} det senaste dygnet.`);
    return { ok: true, n };
  }
  await send({ env, log, amne: "Mejlagenten: utlösaren har slutat starta körningar", rader: VAKT_RADER });
  log("Inga körningar det senaste dygnet. Larmet ligger i inkorgen.");
  return { ok: false, n };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  watch().catch((e) => {
    console.error(`Vakten stannade: ${e.message}`);
    process.exit(1);
  });
}
