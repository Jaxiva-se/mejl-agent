#!/usr/bin/env node
/*
  En körning av mejlagenten: nya mejl i inkorgen sparas i arkivet, och de som väntar på svar får
  ett utkast i utkastmappen, i samma tråd. Ingenting skickas.

  Första körningen börjar vid det som kommer från och med nu. Gamla mejl i inkorgen får inga
  utkast (de läses in med importera.mjs).

  Varje körning läser också nya mejl i skickat till arkivet och jämför kontorets svar med
  agentens utkast (lib/larande.js).

  Miljö: MEJL_IMAP_HOST, MEJL_IMAP_USER, MEJL_IMAP_PASSWORD, ANTHROPIC_API_KEY, och för databasen
  MEJL_D1_DATABASE_ID, CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN. Valfritt: MEJL_UTKASTMAPP,
  MEJL_FRAN, MEJL_EGNA (våra egna adresser, kommaseparerade), MEJL_MAX (mejl per körning, 10),
  CLAUDE_MODEL.

  Skriver bara antal och kategorier, aldrig avsändare eller innehåll.
*/
import { appendFile, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { getState, hasDraft, maxUid, open, prune, saveDraft, saveMail, saveUsage, setState, similarAnswered, threadMails } from "./lib/db.js";
import { appendDraft, connect, ensureFolder, findFolder, flaggedIds, readFolder } from "./lib/imap.js";
import { knowledge } from "./lib/kunskap.js";
import { compareAll } from "./lib/larande.js";
import { lagg } from "./lib/fragor.js";
import { appendRules, interpretReply } from "./lib/regelsvar.js";
import { ftsQuery, parseMail, skipReason } from "./lib/text.js";
import { anthropic, composeReply, writeDraft } from "./lib/utkast.js";
import { takeUsage } from "./lib/claude.js";
import { sort } from "./lib/sortera.js";
import { makeSearch } from "./lib/vektor.js";
import { remind } from "./rapport.mjs";

const RULES = path.join(path.dirname(fileURLToPath(import.meta.url)), "regler.md");

/** The heading in regler.md under which the answers to the agent's questions are kept. */
export const SVAR_RUBRIK = "## Svar på agentens frågor";
const SVAR_OM = "Svar som kontoret gav på agentens frågor i utkasten, sparade av agenten så att den inte frågar igen. Ändra eller ta bort dem som andra regler.";

/** The stored weekly report a mail replies to, or null. */
async function reportFor(db, svarPa) {
  if (!svarPa) return null;
  const v = await getState(db, `rapport:${svarPa}`);
  return v === null ? null : { key: `rapport:${svarPa}`, ...JSON.parse(v) };
}

export async function run({ env = process.env, ai, log = console.log } = {}) {
  const model = env.CLAUDE_MODEL || "claude-sonnet-5-5";
  const max = Number(env.MEJL_MAX || 10);
  const fran = env.MEJL_FRAN || env.MEJL_IMAP_USER;
  const egna = [env.MEJL_IMAP_USER, ...(env.MEJL_EGNA || "").split(",")].map((s) => (s ?? "").trim().toLowerCase()).filter(Boolean);
  const stats = { nya: 0, utkast: 0, hoppade: 0, fel: 0, kategorier: {}, skal: {}, skickade: 0, jamforda: 0, grader: {}, larfel: 0, nyaRegler: [], nyaSvar: [], rensade: 0, forbrukning: {} };
  // The small model that sorts out mail needing no answer. "av" turns the step off.
  const sortModel = env.MEJL_SORTERA_MODELL || "claude-haiku-5-5";

  const db = await open(env);
  const client = connect(env);
  await client.connect();
  try {
    // What the office has sent since last time goes into the archive, so that it is there as an
    // earlier answer, and each answer is compared with the agent's draft to the same mail.
    const sent = env.MEJL_SKICKATMAPP || (await findFolder(client, "\\Sent"));
    if (sent) {
      const box = await readFolder(client, sent);
      const sentKey = `skickat:${box.uidValidity}`;
      let after = await getState(db, sentKey);
      // First time: start after what the import already read, or else at now.
      if (after === null) await setState(db, sentKey, (after = (await maxUid(db, sent)) ?? box.uidNext - 1));
      const batch = [];
      const replies = [];
      let last = Number(after);
      await readFolder(client, sent, { after: last, limit: 200 }, async ({ uid, raw }) => {
        try {
          const m = await parseMail(raw, { mapp: sent, uid, riktning: "ut" });
          // A reply to the weekly report chooses rules; it is not an answer to a customer.
          const rapport = await reportFor(db, m.svarPa);
          if (rapport) replies.push({ m, rapport });
          else batch.push(m);
        } catch {
          // An unreadable sent mail has nothing to teach; it is passed over.
        }
        last = uid;
      });
      if (batch.length) await saveMail(db, batch);
      for (const { m, rapport } of replies) {
        if (rapport.besvarad || !rapport.forslag?.length) continue;
        const { regler } = await interpretReply({ client: (ai ??= anthropic(env)), model, forslag: rapport.forslag, svar: m.text });
        const added = await appendRules(env.MEJL_REGLER || RULES, regler, { vecka: rapport.vecka });
        const tillagda = JSON.parse((await getState(db, "regler:tillagda")) || "[]");
        const datum = new Date().toISOString();
        await setState(db, "regler:tillagda", JSON.stringify([...tillagda, ...added.map((regel) => ({ regel, datum, vecka: rapport.vecka }))].slice(-200)));
        await setState(db, rapport.key, JSON.stringify({ ...rapport, key: undefined, besvarad: true }));
        // A reply to the reminder answers the report too, and the other way round.
        for (const other of [rapport.huvud, rapport.paminnelse_id].filter(Boolean).map((k) => `rapport:${k}`)) {
          const o = JSON.parse((await getState(db, other)) || "null");
          if (o) await setState(db, other, JSON.stringify({ ...o, besvarad: true }));
        }
        stats.nyaRegler.push(...added);
      }
      if (last > Number(after)) await setState(db, sentKey, last);
      stats.skickade = batch.length;
      const learned = await compareAll(db, { ai: () => (ai ??= anthropic(env)), model, max });
      Object.assign(stats, { jamforda: learned.jamforda, grader: learned.grader, larfel: learned.fel });
      if (learned.svar.length) stats.nyaSvar = await appendRules(env.MEJL_REGLER || RULES, learned.svar, { rubrik: SVAR_RUBRIK, om: SVAR_OM });
    }

    // Once a day: mail older than the retention time (MEJL_SPARA_DAGAR, 730) leaves the archive.
    const today = new Date().toISOString().slice(0, 10);
    if ((await getState(db, "rensat")) !== today) {
      const days = Number(env.MEJL_SPARA_DAGAR || 730);
      stats.rensade = await prune(db, new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString());
      // A big first clean-up is done over several days: only mark the day when it is finished.
      if (stats.rensade < 2000) await setState(db, "rensat", today);
    }

    // No reply to this week's report by Wednesday: it goes in the inbox once more.
    await remind({ db, env, log, append: (raw) => client.append("INBOX", raw) }).catch((e) => log(`Påminnelsen gick inte att lägga: ${e.message}`));

    // Where the inbox is right now. The key holds UIDVALIDITY: if the server renumbers the
    // folder, we start over from "now" instead of answering everything again.
    const info = await readFolder(client, "INBOX");
    const key = `inkorg:${info.uidValidity}`;
    let stored = await getState(db, key);
    if (stored === null) {
      // A trial (MEJL_PROV_SENASTE) starts a few mails back, so they get drafts at once.
      const back = Math.max(0, Number(env.MEJL_PROV_SENASTE || 0));
      stored = Math.max(0, info.uidNext - 1 - back);
      await setState(db, key, stored);
      if (!back) {
        log("Första körningen: agenten börjar med mejl som kommer från och med nu.");
        return stats;
      }
      log(`Prov: de senaste ${back} mejlen i inkorgen får utkast.`);
    }

    const incoming = [];
    await readFolder(client, "INBOX", { after: Number(stored), limit: max }, async (m) => incoming.push(m));
    if (!incoming.length) return stats;

    const drafts = env.MEJL_UTKASTMAPP ? await ensureFolder(client, env.MEJL_UTKASTMAPP) : await findFolder(client, "\\Drafts");
    if (!drafts) throw new Error("Hittar ingen utkastmapp. Sätt MEJL_UTKASTMAPP.");
    const kunskap = await knowledge(env);
    const missing = kunskap.kallor.filter((c) => !c.ok).length;
    if (missing) log(`${missing} av ${kunskap.kallor.length} källor på webben gick inte att hämta. Utkasten skrivs utan dem.`);
    const search = await makeSearch(db, env, { log, similarAnswered, ftsQuery });
    if (search.indexerade) log(`Sökningen på innebörd: ${search.indexerade} frågor indexerade nu, ${search.antal ?? 0} totalt.`);
    // The signature under every draft (signatur.txt in the repository root), if there is one.
    const signatur = await readFile(env.MEJL_SIGNATUR_FIL || path.join(path.dirname(fileURLToPath(import.meta.url)), "signatur.txt"), "utf8").catch(() => "");
    // Threads where a mail in the inbox is flagged are handled by a person: no drafts there.
    const flagged = await flaggedIds(client, "INBOX");

    for (const { uid, flags, raw } of incoming) {
      stats.nya++;
      let mejl;
      try {
        mejl = await parseMail(raw, { mapp: "INBOX", uid, riktning: "in" });
        // The agent's own weekly report is not a customer mail: keep it out of the archive.
        // Nor is a copy of the reply to it, which arrives here when it is sent to the mailbox itself.
        if (!mejl.huvuden["x-mejlagenten"] && !(await reportFor(db, mejl.svarPa))) await saveMail(db, [mejl]);
        const inFlaggedThread = flags.has("\\Flagged") || [mejl.svarPa, ...mejl.references].some((id) => id && flagged.has(id));
        const skip = flags.has("\\Answered") ? "redan besvarat" : inFlaggedThread ? "flaggad tråd" : skipReason(mejl, { egna });
        if (skip || (await hasDraft(db, mejl.messageId))) {
          stats.hoppade++;
          const why = skip || "har redan ett utkast";
          stats.skal[why] = (stats.skal[why] ?? 0) + 1;
        } else {
          ai ??= anthropic(env);
          // A cheap first look: mail that needs no answer never reaches the bigger model.
          let sorted = null;
          if (sortModel !== "av") sorted = await sort({ client: ai, model: sortModel, regler: kunskap.regler, mejl }).catch(() => null);
          const tidigare = sorted && !sorted.svarBehovs ? [] : await search.find({ amne: mejl.amne, text: mejl.text, messageId: mejl.messageId });
          const trad = sorted && !sorted.svarBehovs ? [] : (await threadMails(db, [...mejl.references, mejl.svarPa])).filter((t) => t.message_id !== mejl.messageId);
          const svar = sorted && !sorted.svarBehovs
            ? { atgard: "hoppa_over", kategori: sorted.kategori, svar: "", skal: sorted.skal, modell: sortModel }
            : { ...(await writeDraft({ client: ai, model, kunskap, mejl, tidigare, trad })), modell: model };
          // Questions to the reviewer go in a box at the top; the text to the customer stays whole below it.
          const lagt = svar.atgard === "utkast" ? lagg(svar.svar) : { text: "", svar: "", fragor: [] };
          if (svar.atgard === "utkast") {
            await appendDraft(client, drafts, await composeReply({ fran, mejl, svar: lagt.text, signatur }));
            stats.utkast++;
          } else {
            stats.hoppade++;
            const why = svar.modell === sortModel ? "sorteringen: inget svar väntas" : "modellen: inget svar väntas";
            stats.skal[why] = (stats.skal[why] ?? 0) + 1;
          }
          stats.kategorier[svar.kategori] = (stats.kategorier[svar.kategori] ?? 0) + 1;
          await saveDraft(db, { messageId: mejl.messageId, atgard: svar.atgard, kategori: svar.kategori, modell: svar.modell, text: svar.atgard === "utkast" ? lagt.svar : svar.svar, skal: svar.skal, kallor: tidigare.map((t) => t.id), fragor: lagt.fragor });
        }
      } catch (e) {
        // One broken mail must not stop the inbox. It is recorded so it can be found again.
        stats.fel++;
        log(`Mejl med UID ${uid} gick inte att behandla: ${e.message}`);
        if (mejl) await saveDraft(db, { messageId: mejl.messageId, atgard: "fel", kategori: "", modell: model, text: "", skal: String(e.message).slice(0, 300) }).catch(() => {});
      }
      await setState(db, key, uid);
    }
    return stats;
  } finally {
    // The tokens this run used, per model, for the cost in the weekly report.
    stats.forbrukning = takeUsage();
    if (Object.keys(stats.forbrukning).length) await saveUsage(db, new Date().toISOString().slice(0, 10), stats.forbrukning).catch(() => {});
    await client.logout().catch(() => {});
    await db.close();
  }
}

export function summary(stats) {
  const list = (o) => Object.entries(o).map(([k, n]) => `- ${k}: ${n}`).join("\n");
  return [
    `### Mejlagenten: ${stats.nya} nya mejl, ${stats.utkast} utkast, ${stats.hoppade} hoppade över, ${stats.fel} fel`,
    Object.keys(stats.kategorier).length ? `Kategorier:\n${list(stats.kategorier)}` : "",
    Object.keys(stats.skal).length ? `Hoppade över:\n${list(stats.skal)}` : "",
    stats.skickade || stats.jamforda || stats.larfel
      ? `Lärande: ${stats.skickade ?? 0} skickade svar lästa, ${stats.jamforda ?? 0} jämförda med utkastet${stats.larfel ? `, ${stats.larfel} väntar till nästa körning` : ""}${Object.keys(stats.grader ?? {}).length ? `\n${list(stats.grader)}` : ""}`
      : "",
    stats.rensade ? `Rensade ur arkivet (äldre än lagringstiden): ${stats.rensade}` : "",
    Object.keys(stats.forbrukning ?? {}).length ? `Anrop till Claude:\n${Object.entries(stats.forbrukning).map(([m, u]) => `- ${m}: ${u.anrop}`).join("\n")}` : "",
    stats.nyaRegler?.length ? `Nya regler från svar på veckorapporten:\n${stats.nyaRegler.map((r) => `- ${r}`).join("\n")}` : "",
    stats.nyaSvar?.length ? `Sparade svar på agentens frågor:\n${stats.nyaSvar.map((r) => `- ${r}`).join("\n")}` : "",
  ].filter(Boolean).join("\n\n");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  run()
    .then(async (stats) => {
      const text = summary(stats);
      console.log(text);
      if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
      if (stats.fel) process.exit(1);
    })
    .catch((e) => {
      console.error(`Körningen stannade: ${e.message}`);
      process.exit(1);
    });
}
