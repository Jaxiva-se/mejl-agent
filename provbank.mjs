#!/usr/bin/env node
/*
  Provbänken: tar gamla frågor ur arkivet som kontoret har svarat på, låter agenten skriva ett
  utkast till var och en som om de kom i dag, och jämför med svaret som faktiskt skickades.
  Agenten får bara se det som fanns innan svaret skickades: tidigare svar som är äldre, och
  aldrig frågans eget svar. Kunskapen och reglerna är dagens, så en fråga om något som har
  ändrats sedan dess kan få ett annat (och riktigt) svar.

  Kör den före och efter en ändring i regler, kunskap eller modell för att se om det blev
  bättre. Frågorna är från de senaste 12 månaderna (MEJL_PROVBANK_MANADER). Första körningen
  sparar urvalet och de följande tar samma frågor, så att skillnaden beror på ändringen. Texten
  visar också hur många frågor som gick bättre och sämre än förra gången.

  Frågorna går genom sorteringen först, som i en vanlig körning. Det som stoppas där räknas som
  missat, eftersom kontoret svarade.

  Varje utkast bedöms också av modellen mot det skickade svaret: samma, fraga, delvis eller annat i sak
  (lib/bedomning.js). MEJL_BEDOM_MODELL väljer modell för det, "av" stänger av det.

  Till sist slår modellen ihop skälen för "delvis" och "annat" till några mönster med vad som
  skulle hjälpa (kunskap, regel, koppling till ett annat system). Mönstren visas i körningens
  sammanfattning och i nästa veckorapport. Mejlen själva lämnar aldrig databasen.

  Kostar två anrop per fråga (standard 100), en billig sortering och ett anrop för mönstren. Resultatet sparas
  i tabellen provbank, och loggen visar bara antal, andelar och mönster.

    node provbank.mjs [--antal 100]
    node provbank.mjs --nytt-urval   välj nya frågor
    node provbank.mjs --bedom        bedöm de sparade utkasten från senaste körningen igen
    node provbank.mjs --monster      bara mönstren för senaste körningen, utan nya utkast

  Miljö som kor.mjs.
*/
import { appendFile } from "node:fs/promises";
import { getState, open, saveUsage, setState, similarAnswered, threadMails } from "./lib/db.js";
import { knowledge } from "./lib/kunskap.js";
import { mask } from "./lib/maska.js";
import { sort } from "./lib/sortera.js";
import { grad, likhet } from "./lib/larande.js";
import { ftsQuery } from "./lib/text.js";
import { writeDraft } from "./lib/utkast.js";
import { makeAi, models } from "./lib/ai.js";
import { takeUsage } from "./lib/claude.js";
import { cost } from "./lib/priser.js";
import { makeSearch } from "./lib/vektor.js";
import { judge, patternLines, patterns } from "./lib/bedomning.js";

/**
  Answered customer questions, the same selection each time for the same archive. `efter` leaves
  out older ones: an answer from years ago often says something that is no longer true.
*/
export async function sample(db, { antal = 100, efter = "", ids } = {}) {
  const chosen = ids?.length ? `AND f.message_id IN (${ids.map(() => "?").join(", ")})` : "";
  // A fixed order that looks random: by a hash of the id, not by the date or the folder.
  return db.query(
    `SELECT f.message_id AS message_id, f.svar_pa AS svar_pa, f.amne AS amne, f.datum AS datum, f.text AS text,
            (SELECT s.text FROM mejl s WHERE s.svar_pa = f.message_id AND s.riktning = 'ut' ORDER BY s.datum LIMIT 1) AS svar,
            (SELECT s.datum FROM mejl s WHERE s.svar_pa = f.message_id AND s.riktning = 'ut' ORDER BY s.datum LIMIT 1) AS svar_datum
       FROM mejl f
      WHERE f.riktning = 'in' AND length(f.text) > 40
        AND EXISTS (SELECT 1 FROM mejl s WHERE s.svar_pa = f.message_id AND s.riktning = 'ut' AND length(s.text) > 20 AND s.datum >= ?) ${chosen}
      ORDER BY (f.id * 2654435761) % 4294967296
      LIMIT ?`,
    [efter, ...(ids ?? []), antal],
  );
}

const URVAL = "provbank:urval";

/**
  The questions for this run. The first run saves which ones it took, and later runs take the same,
  so that new mail in the archive does not change the selection. Questions that have left the
  archive are replaced with new ones. `nytt` takes others than last time, as far as there are any.
*/
async function selection(db, { antal, manader, now, nytt = false }) {
  const saved = JSON.parse((await getState(db, URVAL)) || "null");
  const known = !nytt && saved?.manader === manader ? saved.ids : [];
  const used = new Set(nytt ? saved?.ids : []);
  const kept = [];
  for (let i = 0; i < known.length; i += 80) kept.push(...(await sample(db, { antal: 80, ids: known.slice(i, i + 80) })));
  kept.sort((a, b) => known.indexOf(a.message_id) - known.indexOf(b.message_id));
  if (kept.length < antal) {
    const from = new Date(now);
    from.setUTCMonth(from.getUTCMonth() - manader);
    const have = new Set(kept.map((q) => q.message_id));
    const more = (await sample(db, { antal: antal + have.size + used.size, efter: from.toISOString() })).filter((q) => !have.has(q.message_id));
    kept.push(...[...more.filter((q) => !used.has(q.message_id)), ...more.filter((q) => used.has(q.message_id))].slice(0, antal - kept.length));
  }
  await setState(db, URVAL, JSON.stringify({ manader, ids: kept.map((q) => q.message_id) }));
  return kept.slice(0, antal);
}

/** Runs `fn` for each item, a few at a time. The first goes alone, so that the rest find the prompt cache. */
async function each(items, fn, width = 4) {
  if (items.length) await fn(items[0]);
  let next = 1;
  await Promise.all(Array.from({ length: width }, async () => {
    while (next < items.length) await fn(items[next++]);
  }));
}

// How good each verdict is. Saying something wrong is worse than saying nothing.
const RANG = { samma: 4, fraga: 3, delvis: 2, missat: 1, annat: 0 };

/** How many of the questions both runs answered went better, worse or the same. */
export async function compareRuns(db, korning, forra) {
  if (!forra || forra === korning) return null;
  const rows = await db.query(
    `SELECT a.bedomning AS nu, b.bedomning AS da FROM provbank a JOIN provbank b ON b.message_id = a.message_id WHERE a.korning = ? AND b.korning = ?`,
    [korning, forra],
  );
  const both = rows.filter((r) => r.nu in RANG && r.da in RANG);
  if (!both.length) return null;
  const n = (f) => both.filter(f).length;
  return { gemensamma: both.length, battre: n((r) => RANG[r.nu] > RANG[r.da]), samre: n((r) => RANG[r.nu] < RANG[r.da]) };
}

export async function bench({ env = process.env, ai, antal = 100, manader = 12, nytt = false, now = new Date(), log = console.log } = {}) {
  const { main: model, judge: judgeModel, sort: sortModel } = models(env);
  const db = await open(env);
  const korning = now.toISOString();
  const stats = { korning, modell: model, antal: 0, fel: 0, grader: {}, summa: 0, sorterade: 0, obedomda: 0, bedomningar: {} };
  try {
    const kunskap = await knowledge(env, { log });
    const client = ai ?? makeAi(env);
    const search = await makeSearch(db, env, { log, similarAnswered, ftsQuery });
    await each(await selection(db, { antal, manader, now, nytt }), async (q) => {
      // Questions taken from quotes have no date of their own: the answer's date stands in.
      const datum = q.datum || q.svar_datum;
      const mejl = { messageId: q.message_id, amne: q.amne, datum, helText: q.text, text: q.text, franNamn: "", bilagor: [] };
      try {
        // The same first look as in an ordinary run: a question stopped there never gets a draft.
        const sorted = sortModel ? await sort({ client, model: sortModel, regler: kunskap.regler, mejl }).catch(() => null) : null;
        let svar;
        if (sorted && !sorted.svarBehovs) {
          svar = { atgard: "hoppa_over", kategori: sorted.kategori, svar: "", skal: `Stoppad av sorteringen: ${sorted.skal}` };
          stats.sorterade++;
        } else {
          const tidigare = await search.find({ amne: q.amne, text: q.text, messageId: q.message_id, fore: q.svar_datum });
          const trad = (await threadMails(db, [q.svar_pa])).filter((t) => t.datum && t.datum < datum);
          // Answered as on the day it came: with today's date an old question is about something past.
          svar = await writeDraft({ client, model, kunskap, mejl, tidigare, trad, idag: datum || undefined });
        }
        const l = svar.atgard === "utkast" ? likhet(svar.svar, q.svar) : 0;
        const g = grad({ atgard: svar.atgard, likhet: l });
        // What the draft says, judged against what was sent. A skipped mail that got an answer is "missat".
        let b = { bedomning: judgeModel ? "missat" : "", skal: mask(svar.skal).slice(0, 400) };
        if (svar.atgard === "utkast") {
          b = { bedomning: "", skal: "" };
          if (judgeModel) b = await judge({ client, model: judgeModel, fraga: q.text, utkast: svar.svar, skickat: q.svar }).catch(() => (stats.obedomda++, b));
        }
        await db.query(
          `INSERT INTO provbank (korning, message_id, kategori, atgard, likhet, grad, utkast, modell, bedomning, bedomning_skal) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [korning, q.message_id, svar.kategori, svar.atgard, l, g, svar.svar, model, b.bedomning, b.skal],
        );
        if (b.bedomning) stats.bedomningar[b.bedomning] = (stats.bedomningar[b.bedomning] ?? 0) + 1;
        stats.antal++;
        stats.summa += l;
        stats.grader[g] = (stats.grader[g] ?? 0) + 1;
      } catch (e) {
        stats.fel++;
        log(`En fråga gick inte att prova: ${e.message}`);
      }
    });
    const forra = JSON.parse((await getState(db, "provbank:senaste")) || "null");
    stats.jamfort = await compareRuns(db, korning, forra?.korning);
    stats.monster = !judgeModel ? [] : await runPatterns({ db, client, model: judgeModel, korning, log });
    const usage = takeUsage();
    await saveUsage(db, korning.slice(0, 10), usage);
    stats.kostnad = cost(usage).dollar;
    stats.medel = stats.antal ? Math.round((100 * stats.summa) / stats.antal) : 0;
    await setState(db, "provbank:senaste", JSON.stringify({ korning, modell: model, medel: stats.medel, antal: stats.antal, grader: stats.grader, bedomningar: stats.bedomningar, monster: stats.monster }));
    const text = benchText(stats, forra);
    log(text);
    if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, `${text}\n`);
    return stats;
  } finally {
    await db.close();
  }
}

/** Patterns in the reasons for "delvis" and "annat" in one run. A failure only loses the patterns. */
async function runPatterns({ db, client, model, korning, log }) {
  const skal = await db.query(
    `SELECT bedomning, kategori, bedomning_skal AS skal FROM provbank WHERE korning = ? AND bedomning IN ('delvis', 'annat') AND bedomning_skal != '' ORDER BY id`,
    [korning],
  );
  try {
    return await patterns({ client, model, skal });
  } catch (e) {
    log(`Mönstren gick inte att ta fram: ${e.message}`);
    return [];
  }
}

/**
  Judges the saved drafts from the latest run again, without writing new ones: for a new judge
  model or changed instructions to it. The earlier verdicts in that run are replaced.
*/
export async function rejudge({ env = process.env, ai, log = console.log } = {}) {
  const db = await open(env);
  try {
    const senaste = JSON.parse((await getState(db, "provbank:senaste")) || "null");
    const { judge: judgeModel } = models(env);
    if (!senaste?.korning || !judgeModel) {
      log(judgeModel ? "Provbänken har inte körts än." : "Bedömningen är avstängd (MEJL_BEDOM_MODELL).");
      return null;
    }
    const client = ai ?? makeAi(env);
    const { korning } = senaste;
    const rows = await db.query(
      `SELECT p.id AS id, p.atgard AS atgard, p.utkast AS utkast, p.bedomning AS bedomning, f.text AS fraga,
              (SELECT s.text FROM mejl s WHERE s.svar_pa = f.message_id AND s.riktning = 'ut' ORDER BY s.datum LIMIT 1) AS svar
         FROM provbank p JOIN mejl f ON f.message_id = p.message_id WHERE p.korning = ? ORDER BY p.id`,
      [korning],
    );
    const bedomningar = {};
    let obedomda = 0;
    let andrade = 0;
    await each(rows, async (r) => {
      let b = { bedomning: r.bedomning };
      // Run without a judge, a skipped question has no verdict yet.
      if (r.atgard !== "utkast" && !r.bedomning) {
        b = { bedomning: "missat" };
        await db.query(`UPDATE provbank SET bedomning = 'missat' WHERE id = ?`, [r.id]);
      }
      if (r.atgard === "utkast" && r.svar) {
        try {
          b = await judge({ client, model: judgeModel, fraga: r.fraga, utkast: r.utkast, skickat: r.svar });
          await db.query(`UPDATE provbank SET bedomning = ?, bedomning_skal = ? WHERE id = ?`, [b.bedomning, b.skal, r.id]);
          if (b.bedomning !== r.bedomning) andrade++;
        } catch {
          obedomda++;
        }
      }
      if (b.bedomning) bedomningar[b.bedomning] = (bedomningar[b.bedomning] ?? 0) + 1;
    });
    const monster = await runPatterns({ db, client, model: judgeModel, korning, log });
    const usage = takeUsage();
    await saveUsage(db, new Date().toISOString().slice(0, 10), usage);
    const nu = { ...senaste, bedomningar, monster };
    await setState(db, "provbank:senaste", JSON.stringify(nu));
    const text = [
      `### Provbänken ${korning.slice(0, 10)}, bedömd igen av ${judgeModel}`, "",
      ...judgedLines(bedomningar), "",
      `Ändrade bedömningar: ${andrade} av ${rows.length}.${obedomda ? ` ${obedomda} gick inte att bedöma och har kvar den gamla.` : ""}`, "",
      ...monsterText(monster), "",
      `Uppskattad kostnad: ${cost(usage).dollar.toFixed(2).replace(".", ",")} dollar.`,
    ].join("\n");
    log(text);
    if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, `${text}\n`);
    return nu;
  } finally {
    await db.close();
  }
}

/** Only the patterns for the latest run, without new drafts. */
export async function patternsOnly({ env = process.env, ai, log = console.log } = {}) {
  const db = await open(env);
  try {
    const senaste = JSON.parse((await getState(db, "provbank:senaste")) || "null");
    if (!senaste?.korning) {
      log("Provbänken har inte körts än.");
      return [];
    }
    const { main, judge: vald } = models(env);
    const model = vald || main;
    const monster = await runPatterns({ db, client: ai ?? makeAi(env), model, korning: senaste.korning, log });
    const usage = takeUsage();
    await saveUsage(db, new Date().toISOString().slice(0, 10), usage);
    await setState(db, "provbank:senaste", JSON.stringify({ ...senaste, monster }));
    const text = [
      `### Provbänken ${senaste.korning.slice(0, 10)}: vad som skiljer`,
      "",
      ...monsterText(monster),
      "",
      `Uppskattad kostnad: ${cost(usage).dollar.toFixed(2).replace(".", ",")} dollar.`,
    ].join("\n");
    log(text);
    if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, `${text}\n`);
    return monster;
  } finally {
    await db.close();
  }
}

const monsterText = (monster) => (monster.length ? patternLines(monster, { markdown: true }) : ["Inga skäl att sammanfatta."]);

const pct = (n, of) => (of ? `${Math.round((100 * n) / of)} %` : "0 %");

const NAMN = { samma: "samma", fraga: "frågar granskaren om det som avgör", delvis: "delvis", annat: "annat", missat: "missat svar" };

/** The verdicts as lines with shares, best first. */
function judgedLines(b) {
  const total = Object.keys(NAMN).reduce((n, k) => n + (b[k] ?? 0), 0);
  return Object.entries(NAMN).map(([k, namn]) => `- ${namn}: ${b[k] ?? 0} (${pct(b[k] ?? 0, total)})`);
}

export function benchText(s, forra) {
  const order = ["skickat nästan som det var", "ändrat", "omskrivet", "missat svar"];
  const b = s.bedomningar ?? {};
  const judged = Object.keys(NAMN).reduce((n, k) => n + (b[k] ?? 0), 0);
  const f = forra?.bedomningar;
  const was = f && Object.keys(f).length ? `samma ${f.samma ?? 0}, frågar ${f.fraga ?? 0}, delvis ${f.delvis ?? 0}, annat ${f.annat ?? 0}, missat ${f.missat ?? 0}` : "";
  const lines = [
    `### Provbänken: ${s.antal} gamla frågor`,
    "",
    ...(s.modell ? [`Utkasten är skrivna av ${s.modell}.`, ""] : []),
    ...(judged
      ? [
          "Säger utkastet samma sak som svaret som skickades?",
          "",
          ...judgedLines(b),
          ...(s.sorterade ? ["", `Av de missade stoppades ${s.sorterade} redan av sorteringen.`] : []),
          ...(s.obedomda ? ["", `${s.obedomda} utkast gick inte att bedöma och räknas inte.`] : []),
          ...(was ? ["", `Förra gången${forra.modell ? ` (${forra.modell})` : ""}: ${was}.`] : []),
          ...(s.jamfort ? ["", `Samma fråga för fråga mot förra gången (${s.jamfort.gemensamma} gemensamma): ${s.jamfort.battre} bättre, ${s.jamfort.samre} sämre, ${s.jamfort.gemensamma - s.jamfort.battre - s.jamfort.samre} lika.`] : []),
          "",
          "Ordlikhet, för jämförelse:",
          "",
        ]
      : []),
    `Likhet med det skickade svaret i snitt: ${s.medel} %${forra ? ` (förra gången ${forra.medel} % på ${forra.antal} frågor)` : ""}.`,
    "",
    ...order.map((g) => `- ${g}: ${s.grader[g] ?? 0} (${pct(s.grader[g] ?? 0, s.antal)})`),
    ...(!judged && s.sorterade ? ["", `Av de missade stoppades ${s.sorterade} redan av sorteringen.`] : []),
    "",
    ...(s.monster?.length ? ["Vad som skiljer, när utkastet säger delvis eller något annat:", "", ...monsterText(s.monster), ""] : []),
    `Uppskattad kostnad: ${s.kostnad.toFixed(2).replace(".", ",")} dollar.${s.fel ? ` ${s.fel} frågor gick inte att prova.` : ""}`,
    "",
    "Likheten räknar ord i samma ordning, så ett bra svar med andra ord får lågt. Jämför körningar med varandra, inte med 100 %. Utkasten, bedömningen och skälet finns i tabellen provbank.",
  ];
  return lines.join("\n");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const i = process.argv.indexOf("--antal");
  const antal = Math.max(1, Math.min(500, Number(i > 0 ? process.argv[i + 1] : process.env.MEJL_PROVBANK_ANTAL) || 100));
  const manader = Math.max(1, Math.min(120, Number(process.env.MEJL_PROVBANK_MANADER) || 12));
  const has = (flag) => process.argv.includes(flag);
  const run = has("--monster") ? patternsOnly() : has("--bedom") ? rejudge() : bench({ antal, manader, nytt: has("--nytt-urval") });
  run.catch((e) => {
    console.error(`Provbänken stannade: ${e.message}`);
    process.exit(1);
  });
}
