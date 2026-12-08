#!/usr/bin/env node
/*
  Provbänken: tar gamla frågor ur arkivet som kontoret har svarat på, låter agenten skriva ett
  utkast till var och en som om de kom i dag, och jämför med svaret som faktiskt skickades.
  Agenten får bara se det som fanns innan svaret skickades: tidigare svar som är äldre, och
  aldrig frågans eget svar. Kunskapen och reglerna är dagens, så en fråga om något som har
  ändrats sedan dess kan få ett annat (och riktigt) svar.

  Kör den före och efter en ändring i regler, kunskap eller modell för att se om det blev
  bättre. Samma urval används varje gång (frågorna väljs med ett fast frö), så skillnaden beror
  på ändringen och inte på frågorna.

  Varje utkast bedöms också av Claude mot det skickade svaret: samma, delvis eller annat i sak
  (lib/bedomning.js). MEJL_BEDOM_MODELL väljer modell för det, "av" stänger av det.

  Till sist slår Claude ihop skälen för "delvis" och "annat" till några mönster med vad som
  skulle hjälpa (kunskap, regel, koppling till ett annat system). Mönstren visas i körningens
  sammanfattning och i nästa veckorapport. Mejlen själva lämnar aldrig databasen.

  Kostar två anrop till Claude per fråga (standard 100) och ett för mönstren. Resultatet sparas
  i tabellen provbank, och loggen visar bara antal, andelar och mönster.

    node provbank.mjs [--antal 100]
    node provbank.mjs --monster      bara mönstren för senaste körningen, utan nya utkast

  Miljö som kor.mjs.
*/
import { appendFile } from "node:fs/promises";
import { getState, open, saveUsage, setState, similarAnswered, threadMails } from "./lib/db.js";
import { knowledge } from "./lib/kunskap.js";
import { grad, likhet } from "./lib/larande.js";
import { ftsQuery } from "./lib/text.js";
import { anthropic, writeDraft } from "./lib/utkast.js";
import { takeUsage } from "./lib/claude.js";
import { cost } from "./lib/priser.js";
import { makeSearch } from "./lib/vektor.js";
import { judge, patternLines, patterns } from "./lib/bedomning.js";

/** Answered customer questions, the same selection each time for the same archive. */
export async function sample(db, { antal = 100 } = {}) {
  // A fixed order that looks random: by a hash of the id, not by the date or the folder.
  return db.query(
    `SELECT f.message_id AS message_id, f.svar_pa AS svar_pa, f.amne AS amne, f.datum AS datum, f.text AS text,
            (SELECT s.text FROM mejl s WHERE s.svar_pa = f.message_id AND s.riktning = 'ut' ORDER BY s.datum LIMIT 1) AS svar,
            (SELECT s.datum FROM mejl s WHERE s.svar_pa = f.message_id AND s.riktning = 'ut' ORDER BY s.datum LIMIT 1) AS svar_datum
       FROM mejl f
      WHERE f.riktning = 'in' AND length(f.text) > 40
        AND EXISTS (SELECT 1 FROM mejl s WHERE s.svar_pa = f.message_id AND s.riktning = 'ut' AND length(s.text) > 20)
      ORDER BY (f.id * 2654435761) % 4294967296
      LIMIT ?`,
    [antal],
  );
}

export async function bench({ env = process.env, ai, antal = 100, now = new Date(), log = console.log } = {}) {
  const model = env.CLAUDE_MODEL || "claude-sonnet-5-5";
  const db = await open(env);
  const korning = now.toISOString();
  const judgeModel = env.MEJL_BEDOM_MODELL || model;
  const stats = { korning, antal: 0, fel: 0, grader: {}, summa: 0, missat: 0, bedomningar: {} };
  try {
    const kunskap = await knowledge(env);
    const client = ai ?? anthropic(env);
    const search = await makeSearch(db, env, { log, similarAnswered, ftsQuery });
    for (const q of await sample(db, { antal })) {
      // Questions taken from quotes have no date of their own: the answer's date stands in.
      const datum = q.datum || q.svar_datum;
      const mejl = { messageId: q.message_id, amne: q.amne, datum, helText: q.text, text: q.text, franNamn: "", bilagor: [] };
      try {
        const tidigare = await search.find({ amne: q.amne, text: q.text, messageId: q.message_id, fore: q.svar_datum });
        const trad = (await threadMails(db, [q.svar_pa])).filter((t) => t.datum && t.datum < datum);
        const svar = await writeDraft({ client, model, kunskap, mejl, tidigare, trad });
        const l = svar.atgard === "utkast" ? likhet(svar.svar, q.svar) : 0;
        const g = grad({ atgard: svar.atgard, likhet: l });
        // What the draft says, judged against what was sent. A skipped mail that got an answer is "missat".
        let b = { bedomning: "missat", skal: "" };
        if (svar.atgard === "utkast" && judgeModel !== "av") {
          b = await judge({ client, model: judgeModel, fraga: q.text, utkast: svar.svar, skickat: q.svar }).catch(() => ({ bedomning: "", skal: "" }));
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
    }
    stats.monster = judgeModel === "av" ? [] : await runPatterns({ db, client, model: judgeModel, korning, log });
    const usage = takeUsage();
    await saveUsage(db, korning.slice(0, 10), usage);
    stats.kostnad = cost(usage).dollar;
    stats.medel = stats.antal ? Math.round((100 * stats.summa) / stats.antal) : 0;
    const forra = JSON.parse((await getState(db, "provbank:senaste")) || "null");
    await setState(db, "provbank:senaste", JSON.stringify({ korning, medel: stats.medel, antal: stats.antal, grader: stats.grader, bedomningar: stats.bedomningar, monster: stats.monster }));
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

/** Only the patterns for the latest run, without new drafts. */
export async function patternsOnly({ env = process.env, ai, log = console.log } = {}) {
  const db = await open(env);
  try {
    const senaste = JSON.parse((await getState(db, "provbank:senaste")) || "null");
    if (!senaste?.korning) {
      log("Provbänken har inte körts än.");
      return [];
    }
    const vald = env.MEJL_BEDOM_MODELL && env.MEJL_BEDOM_MODELL !== "av" ? env.MEJL_BEDOM_MODELL : "";
    const model = vald || env.CLAUDE_MODEL || "claude-sonnet-5-5";
    const monster = await runPatterns({ db, client: ai ?? anthropic(env), model, korning: senaste.korning, log });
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

export function benchText(s, forra) {
  const order = ["skickat nästan som det var", "ändrat", "omskrivet", "missat svar"];
  const b = s.bedomningar ?? {};
  const judged = ["samma", "delvis", "annat", "missat"].reduce((n, k) => n + (b[k] ?? 0), 0);
  const f = forra?.bedomningar;
  const was = f && Object.keys(f).length ? `samma ${f.samma ?? 0}, delvis ${f.delvis ?? 0}, annat ${f.annat ?? 0}, missat ${f.missat ?? 0}` : "";
  const lines = [
    `### Provbänken: ${s.antal} gamla frågor`,
    "",
    ...(judged
      ? [
          "Säger utkastet samma sak som svaret som skickades?",
          "",
          `- samma: ${b.samma ?? 0} (${pct(b.samma ?? 0, judged)})`,
          `- delvis: ${b.delvis ?? 0} (${pct(b.delvis ?? 0, judged)})`,
          `- annat: ${b.annat ?? 0} (${pct(b.annat ?? 0, judged)})`,
          `- missat svar: ${b.missat ?? 0} (${pct(b.missat ?? 0, judged)})`,
          ...(was ? ["", `Förra gången: ${was}.`] : []),
          "",
          "Ordlikhet, för jämförelse:",
          "",
        ]
      : []),
    `Likhet med det skickade svaret i snitt: ${s.medel} %${forra ? ` (förra gången ${forra.medel} % på ${forra.antal} frågor)` : ""}.`,
    "",
    ...order.map((g) => `- ${g}: ${s.grader[g] ?? 0} (${pct(s.grader[g] ?? 0, s.antal)})`),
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
  const run = process.argv.includes("--monster") ? patternsOnly() : bench({ antal });
  run.catch((e) => {
    console.error(`Provbänken stannade: ${e.message}`);
    process.exit(1);
  });
}
