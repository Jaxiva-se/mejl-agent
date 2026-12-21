#!/usr/bin/env node
/*
  Veckorapporten: lägger ett mejl i inkorgen med veckans siffror, vad agenten lärt sig och
  förslag på nya regler. Körs varje måndag morgon från .github/workflows/mejl.yml.

  Miljö som kor.mjs. Valfritt: MEJL_RAPPORT_SVAR, adressen som svar på rapporten ska gå till
  (annars brevlådan själv). Svarar man från brevlådan läser nästa körning svaret i skickat
  och lägger in de valda förslagen i regler.md (lib/regelsvar.js).

  Skriver bara antal, aldrig avsändare eller innehåll.
*/
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { getState, open, saveUsage, setState } from "./lib/db.js";
import { connect } from "./lib/imap.js";
import { takeUsage } from "./lib/claude.js";
import { makeAi, models } from "./lib/ai.js";
import { businessName } from "./lib/kunskap.js";
import { collect, composeReport, isoWeek, reportText, summarize } from "./lib/rapport.js";

const RULES = path.join(path.dirname(fileURLToPath(import.meta.url)), "regler.md");

export async function report({ env = process.env, ai, now = new Date(), log = console.log } = {}) {
  const model = models(env).main;
  const db = await open(env);
  try {
    const stats = await collect(db, { now });
    let summary;
    if (stats.lardomar.length) {
      const regler = await readFile(env.MEJL_REGLER || RULES, "utf8").catch(() => "");
      summary = await summarize({ client: ai ?? makeAi(env), model, lardomar: stats.lardomar, regler, namn: await businessName(env) });
    }
    const vecka = isoWeek(now);
    // Rules added from replies since the last report: each is listed once.
    const tillagda = JSON.parse((await getState(db, "regler:tillagda")) || "[]");
    const nya = tillagda.filter((r) => !r.rapporterad);
    const nyaRegler = nya.filter((r) => r.kalla !== "svar").map((r) => r.regel);
    const nyaSvar = nya.filter((r) => r.kalla === "svar").map((r) => r.regel);
    // The test bench, once: only a run that came after the last report.
    const forraRapport = (await getState(db, "rapport:senast")) || "";
    const senaste = JSON.parse((await getState(db, "provbank:senaste")) || "null");
    const provbank = senaste?.korning && senaste.korning > forraRapport ? senaste : null;
    const text = reportText(stats, summary, { vecka, nyaRegler, nyaSvar, provbank });
    const brevlada = env.MEJL_IMAP_USER;
    // The id lets the run recognise a reply to this report in the sent folder.
    const messageId = `rapport-${vecka}-${now.getTime()}@mejlagenten`;
    const raw = await composeReport({ till: brevlada, fran: env.MEJL_FRAN || brevlada, svarTill: env.MEJL_RAPPORT_SVAR, vecka, text, messageId });

    const client = connect(env);
    await client.connect();
    try {
      await client.append("INBOX", raw);
    } finally {
      await client.logout().catch(() => {});
    }
    await setState(db, "rapport:senast", now.toISOString());
    if (nya.length) await setState(db, "regler:tillagda", JSON.stringify(tillagda.map((r) => ({ ...r, rapporterad: true }))));
    // The text is kept for the reminder: counts, lessons and proposals, no names or content.
    await setState(db, `rapport:${messageId}`, JSON.stringify({ vecka, forslag: summary?.forslag ?? [], besvarad: false, skapad: now.toISOString(), text }));
    await setState(db, "rapport:senaste", messageId);
    log(`Veckorapport vecka ${vecka}: ${stats.utkast} utkast, ${stats.lardomar.length} lärdomar, ${summary?.forslag.length ?? 0} förslag på regler`);
    return { vecka, stats, summary, text, messageId };
  } finally {
    const used = takeUsage();
    if (Object.keys(used).length) await saveUsage(db, new Date().toISOString().slice(0, 10), used).catch(() => {});
    await db.close();
  }
}

const DAYS = { mån: 1, tis: 2, ons: 3, tor: 4, fre: 5, lör: 6, sön: 7 };

/** Weekday (1 Monday to 7 Sunday) and hour in Sweden. */
export function swedishTime(now) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("sv-SE", { weekday: "short", hour: "2-digit", hourCycle: "h23", timeZone: "Europe/Stockholm" }).formatToParts(now).map((p) => [p.type, p.value]));
  return { dag: DAYS[parts.weekday.replace(".", "")], timme: Number(parts.hour) };
}

/** The date in Sweden, as 2026-12-21. */
const swedishDate = (d) => new Date(d).toLocaleDateString("sv-SE", { timeZone: "Europe/Stockholm" });

/** Whether this week's report has been made. False also when none was ever made. */
export async function reportDone(db, now = new Date()) {
  const senast = await getState(db, "rapport:senast");
  if (!senast) return false;
  const monday = swedishDate(now.getTime() - (swedishTime(now).dag - 1) * 86_400_000);
  return swedishDate(senast) >= monday;
}

/**
  Whether the weekly report has been missed: it has been made before, but not this week, and it
  is past ten on Monday (its own schedule is earlier). Then the ordinary run makes it.
*/
export async function reportDue(db, now = new Date()) {
  if (!(await getState(db, "rapport:senast"))) return false;
  const { dag, timme } = swedishTime(now);
  return (dag > 1 || timme >= 10) && !(await reportDone(db, now));
}

/** The scheduled report, unless an ordinary run already made this week's. */
async function scheduled() {
  if (process.env.GITHUB_EVENT_NAME === "schedule") {
    const db = await open(process.env);
    const done = await reportDone(db).finally(() => db.close());
    if (done) return console.log("Veckans rapport ligger redan i inkorgen.");
  }
  await report();
}

/**
  The reminder: when this week's report has proposals and nobody has replied by Wednesday
  (MEJL_PAMINNELSE_DAG, 3; "av" turns it off) at 09, the report is put in the inbox once more.
  A reply to either mail counts. Only once per report. Called by every run; costs two reads.
*/
export async function remind({ db, env = process.env, now = new Date(), log = console.log, append }) {
  if (env.MEJL_PAMINNELSE_DAG === "av") return false;
  const id = await getState(db, "rapport:senaste");
  if (!id) return false;
  const r = JSON.parse((await getState(db, `rapport:${id}`)) || "null");
  if (!r || r.besvarad || r.paminnelse || !r.forslag?.length || !r.text) return false;
  const { dag, timme } = swedishTime(now);
  const days = (now - new Date(r.skapad)) / 86_400_000;
  if (days > 6 || dag < Number(env.MEJL_PAMINNELSE_DAG || 3) || timme < 9) return false;
  const messageId = `rapport-${r.vecka}-paminnelse-${now.getTime()}@mejlagenten`;
  const brevlada = env.MEJL_IMAP_USER;
  const text = `Påminnelse: veckorapporten nedan har förslag på regler som ingen har svarat på än. Svara på det här mejlet med numren på de regler du vill ha, eller "inga".\n\n${r.text}`;
  const raw = await composeReport({ till: brevlada, fran: env.MEJL_FRAN || brevlada, svarTill: env.MEJL_RAPPORT_SVAR, vecka: r.vecka, text, messageId, amne: `Påminnelse: veckorapport vecka ${r.vecka}` });
  await append(raw);
  await setState(db, `rapport:${messageId}`, JSON.stringify({ vecka: r.vecka, forslag: r.forslag, besvarad: false, huvud: id }));
  await setState(db, `rapport:${id}`, JSON.stringify({ ...r, paminnelse: now.toISOString(), paminnelse_id: messageId }));
  log(`Påminnelse om veckorapporten vecka ${r.vecka} ligger i inkorgen.`);
  return true;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  scheduled().catch((e) => {
    console.error(`Rapporten stannade: ${e.message}`);
    process.exit(1);
  });
}
