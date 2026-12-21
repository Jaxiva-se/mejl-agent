#!/usr/bin/env node
/*
  Vakten: en gång om dagen kontrollerar den att utlösaren har startat körningar, och att någon av
  dem har lyckats. Den räknar ut de senaste tiderna då utlösaren skulle ha startat en körning
  (TIMMAR i utlosare/wrangler.toml, svensk tid) och tittar bara på dem, så att den märker ett
  stopp samma dag, och inte larmar för natten. Har inget startat (tokenen har gått ut eller
  tagits bort, workern är avstängd, Cloudflare är nere) läggs ett mejl i inkorgen som säger vad som
  ska göras. Körs av GitHubs eget schema, så den fungerar fast utlösaren inte gör det. Är
  utgiftsgränsen för GitHub Actions nådd startar inte vakten heller: då kommer bara GitHubs mejl.

  Miljö: GITHUB_TOKEN (flödets egen, Actions: read), GITHUB_REPOSITORY, och brevlådan som för
  larm.mjs. Valfritt MEJL_TIMMAR ("9-17").
*/
import { readFileSync } from "node:fs";
import { alarm } from "./larm.mjs";
import { swedishHour } from "./utlosare/worker.js";

const HOUR = 60 * 60 * 1000;

function hours(env) {
  if (env.MEJL_TIMMAR) return env.MEJL_TIMMAR;
  try {
    return readFileSync(new URL("./utlosare/wrangler.toml", import.meta.url), "utf8").match(/^TIMMAR\s*=\s*"(\d+-\d+)"/m)?.[1] ?? "9-17";
  } catch {
    return "9-17";
  }
}

/**
  The latest times the trigger should have started a run, newest first. It fires at minute 13 of
  every hour; a run gets 30 minutes to be finished before it counts as expected. Two of them, so
  that the watch before noon looks at this morning and not at yesterday.
*/
export function expectedSlots(now, timmar = "9-17", antal = 2) {
  const [from, to] = timmar.split("-").map(Number);
  const out = [];
  const t = new Date(now.getTime() - HOUR / 2);
  if (t.getUTCMinutes() < 13) t.setTime(t.getTime() - HOUR);
  t.setUTCMinutes(13, 0, 0);
  for (let i = 0; i < 48 && out.length < antal; i++, t.setTime(t.getTime() - HOUR)) {
    const h = swedishHour(t);
    if (h >= from && h <= to) out.push(new Date(t));
  }
  return out;
}

/** The runs that the trigger (or a person) started since `since`: { startade, lyckade }. */
export async function startedRuns({ env, since, fetchImpl = fetch }) {
  const api = env.GITHUB_API_URL || "https://api.github.com";
  const url = `${api}/repos/${env.GITHUB_REPOSITORY}/actions/workflows/mejl.yml/runs?event=workflow_dispatch&created=%3E%3D${since.toISOString()}&per_page=100`;
  const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: "application/vnd.github+json" } });
  if (!res.ok) throw new Error(`GitHub svarade ${res.status}`);
  const runs = (await res.json()).workflow_runs ?? [];
  // A run still going has not failed.
  return { startade: runs.length, lyckade: runs.filter((r) => r.conclusion === "success" || r.status !== "completed").length };
}

export const VAKT_RADER = [
  "Utlösaren har inte startat de senaste körningarna av mejlagenten, så inga nya utkast skrivs.",
  "",
  "Det vanligaste skälet är att GitHub-tokenen har gått ut. Så här rättar du det:",
  "1. Skapa en ny token på GitHub: Settings, Developer settings, Fine-grained tokens. Bara det här repot, Actions: Read and write.",
  "2. Byt hemligheten GITHUB_TOKEN i Cloudflare: Workers & Pages, workern, Settings, Variables and Secrets.",
  "",
  "Kontrollera sedan på adminsidan att nya körningar kommer. Ingenting har skickats.",
];

export const FEL_RADER = [
  "Utlösaren startar mejlagenten, men ingen av de senaste körningarna har gått igenom utan fel. Några mejl, eller alla, kan sakna utkast.",
  "",
  "Så här ser du varför:",
  "1. Öppna repot på GitHub, fliken Actions, och den senaste körningen.",
  "2. Sammanfattningen säger hur många utkast som skrevs och vad som gick fel.",
  "",
  "Mejlen ligger kvar i inkorgen och får utkast när körningarna fungerar igen. Ingenting har skickats.",
];

export async function watch({ env = process.env, now = new Date(), fetchImpl = fetch, log = console.log, send = alarm } = {}) {
  const slots = expectedSlots(now, hours(env));
  // A few minutes early, in case the clocks differ.
  const since = new Date(slots.at(-1).getTime() - 5 * 60 * 1000);
  const r = await startedRuns({ env, since, fetchImpl });
  if (r.lyckade > 0) {
    log(`Utlösaren har startat ${r.startade === 1 ? "en körning" : `${r.startade} körningar`} vid de senaste tiderna.`);
    return { ok: true, ...r };
  }
  if (r.startade) await send({ env, log, amne: "Mejlagenten: de senaste körningarna har misslyckats", rader: FEL_RADER });
  else await send({ env, log, amne: "Mejlagenten: utlösaren har slutat starta körningar", rader: VAKT_RADER });
  log(`${r.startade ? "Ingen av körningarna har lyckats" : "Inga körningar"} vid de senaste tiderna. Larmet ligger i inkorgen.`);
  return { ok: false, ...r };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  watch().catch((e) => {
    console.error(`Vakten stannade: ${e.message}`);
    process.exit(1);
  });
}
