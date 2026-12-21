#!/usr/bin/env node
/*
  En körning av mejlagenten: nya mejl i inkorgen sparas i arkivet, och de som väntar på svar får
  ett utkast i utkastmappen, i samma tråd. Ingenting skickas.

  Första körningen börjar vid det som kommer från och med nu. Gamla mejl i inkorgen får inga
  utkast (de läses in med importera.mjs).

  Varje körning läser också nya mejl i skickat till arkivet och jämför kontorets svar med
  agentens utkast (lib/larande.js).

  Miljö: MEJL_IMAP_HOST, MEJL_IMAP_USER, MEJL_IMAP_PASSWORD, AI-tjänsten (lib/ai.js: MEJL_AI och
  dess nyckel) och databasen (lib/db.js: MEJL_DATABAS). Valfritt: MEJL_UTKASTMAPP, MEJL_FRAN,
  MEJL_EGNA (våra egna adresser, kommaseparerade), MEJL_MAX (mejl per körning, 10), MEJL_MODELL.

  Går ett mejl inte att behandla provas det igen i nästa körning, högst tre gånger. Är det
  AI-tjänsten som inte svarar (nyckeln, betalningen, ett avbrott) stannar körningen där, och nästa
  fortsätter med samma mejl.

  Skriver bara antal och kategorier, aldrig avsändare eller innehåll.
*/
import { appendFile, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { draftPlaced, getState, hasDraft, hasReply, maxUid, open, prune, removeThreads, saveDraft, saveMail, saveUsage, sensitiveIds, sensitiveKey, setState, similarAnswered, threadMails, unfinishedDraft } from "./lib/db.js";
import { appendDraft, connect, ensureFolder, excludedFolders, findFolder, flaggedIds, hasReplyTo, readFolder, whichIds } from "./lib/imap.js";
import { knowledge } from "./lib/kunskap.js";
import { compareAll } from "./lib/larande.js";
import { lagg } from "./lib/fragor.js";
import { appendRules, interpretReply } from "./lib/regelsvar.js";
import { ftsQuery, parseMail, skipReason } from "./lib/text.js";
import { composeReply, writeDraft } from "./lib/utkast.js";
import { makeAi, models } from "./lib/ai.js";
import { takeUsage } from "./lib/claude.js";
import { sort } from "./lib/sortera.js";
import { makeSearch } from "./lib/vektor.js";
import { remind, report, reportDue } from "./rapport.mjs";

const RULES = path.join(path.dirname(fileURLToPath(import.meta.url)), "regler.md");

/** The heading in regler.md under which the answers to the agent's questions are kept. */
export const SVAR_RUBRIK = "## Svar på agentens frågor";
const SVAR_OM = "Svar som kontoret gav på agentens frågor i utkasten, sparade av agenten så att den inte frågar igen. De andra reglerna i filen går före. Ändra eller ta bort dem som andra regler.";

// A mail that fails is tried this many times in all. A mail at which the AI service has failed
// this many runs in a row is taken to be the cause itself, so that it does not block the inbox.
const MAX_FORSOK = 3;
const MAX_STOPP = 6;

/**
  Whether an error is the AI service's and not the mail's: "konto" (key, payment, quota, a model
  that does not exist) or "avbrott" (no contact, a fault on their side, or too much at once, which
  one very large mail can cause by itself). Empty otherwise.
*/
export function serviceFault(e) {
  const status = Number(e?.status);
  const text = e?.message ?? "";
  // "Rate limit" messages may mention the billing page, so for 429 only a spent quota counts.
  if (/insufficient_quota|exceeded your current quota|credit balance|usage limits/i.test(text) || (status !== 429 && /billing/i.test(text))) return "konto";
  if ([401, 402, 403, 404].includes(status)) return "konto";
  if (e?.avbrott || status === 429 || status >= 500 || /^APIConnection/.test(e?.constructor?.name ?? "")) return "avbrott";
  return "";
}

/** The stored weekly report a mail replies to, or null. */
async function reportFor(db, svarPa) {
  if (!svarPa) return null;
  const v = await getState(db, `rapport:${svarPa}`);
  return v === null ? null : { key: `rapport:${svarPa}`, ...JSON.parse(v) };
}

export async function run({ env = process.env, ai, log = console.log, connectTo = connect } = {}) {
  // The small sorting model sorts out mail needing no answer; "" when MEJL_SORTERA_MODELL=av.
  const { main: model, sort: sortModel } = models(env);
  const max = Number(env.MEJL_MAX || 10);
  const fran = env.MEJL_FRAN || env.MEJL_IMAP_USER;
  const egna = [env.MEJL_IMAP_USER, ...(env.MEJL_EGNA || "").split(",")].map((s) => (s ?? "").trim().toLowerCase()).filter(Boolean);
  const stats = { nya: 0, utkast: 0, hoppade: 0, fel: 0, uppgivna: 0, kategorier: {}, skal: {}, skickade: 0, jamforda: 0, grader: {}, larfel: 0, nyaRegler: [], nyaSvar: [], rensade: 0, forbrukning: {} };

  const db = await open(env);
  let client = connectTo(env);
  await client.connect();
  // The server may close the connection while the model is writing: connect again when it has.
  const live = async () => {
    if (client.usable !== false) return client;
    client = connectTo(env);
    await client.connect();
    return client;
  };
  try {
    const signatur = await readFile(env.MEJL_SIGNATUR_FIL || path.join(path.dirname(fileURLToPath(import.meta.url)), "signatur.txt"), "utf8").catch(() => "");
    stats.rapportSaknas = await reportDue(db);
    // What the office has sent since last time goes into the archive, so that it is there as an
    // earlier answer, and each answer is compared with the agent's draft to the same mail.
    const sent = env.MEJL_SKICKATMAPP || (await findFolder(client, "\\Sent"));
    if (sent) {
      const box = await readFolder(client, sent);
      const sentKey = `skickat:${box.uidValidity}`;
      let after = await getState(db, sentKey);
      // First time: start after what the import already read, or else at now. Never above the folder's
      // own numbers: after a move to another server they start over.
      if (after === null) await setState(db, sentKey, (after = Math.min((await maxUid(db, sent)) ?? Infinity, box.uidNext - 1)));
      let batch = [];
      const replies = [];
      let last = Number(after);
      await readFolder(client, sent, { after: last, limit: 200 }, async ({ uid, raw }) => {
        try {
          const m = await parseMail(raw, { mapp: sent, uid, riktning: "ut" });
          // A reply to the weekly report chooses rules; it is not an answer to a customer.
          const rapport = await reportFor(db, m.svarPa);
          if (rapport) replies.push({ m, rapport, uid });
          else batch.push(m);
        } catch {
          // An unreadable sent mail has nothing to teach; it is passed over.
        }
        last = uid;
      });
      if (batch.length) {
        // An answer in a thread from an excluded folder, or to a sensitive mail, stays out of the
        // archive as well: it is about the same thing, and quotes the question.
        const hidden = await sensitiveIds(db);
        const paths = await excludedFolders(client, (env.MEJL_UTESLUT || "").split(","));
        if (paths.length) {
          const parents = [...new Set(batch.flatMap((m) => [m.svarPa, m.references[0]]))].filter(Boolean);
          const moved = await whichIds(client, paths, parents);
          for (const id of moved) hidden.add(id);
          // The question may have passed through the inbox before it was moved there.
          await removeThreads(db, moved);
        }
        batch = batch.filter((m) => ![m.svarPa, ...m.references].some((id) => hidden.has(id)));
        if (batch.length) await saveMail(db, batch);
      }
      for (const { m, rapport, uid } of replies) {
        if (rapport.besvarad || !rapport.forslag?.length) continue;
        let regler;
        try {
          ({ regler } = await interpretReply({ client: (ai ??= makeAi(env)), model, forslag: rapport.forslag, svar: m.text }));
        } catch (e) {
          // It must not stop the inbox. The reply is read again next time, at most three times
          // when the fault is not the AI service's.
          stats.fel++;
          const n = (rapport.forsok ?? 0) + (serviceFault(e) ? 0 : 1);
          const { key: rapportKey, ...sparad } = rapport;
          await setState(db, rapportKey, JSON.stringify({ ...sparad, forsok: n }));
          log(`Svaret på veckorapporten gick inte att tolka: ${e.message}${n >= MAX_FORSOK ? ` (försök ${n} av ${MAX_FORSOK}, provas inte igen: lägg in reglerna för hand)` : ""}`);
          if (n < MAX_FORSOK) last = Math.min(last, uid - 1);
          continue;
        }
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
      const learned = await compareAll(db, { ai: () => (ai ??= makeAi(env)), model, max, signatur, regler: await readFile(env.MEJL_REGLER || RULES, "utf8").catch(() => "") });
      Object.assign(stats, { jamforda: learned.jamforda, grader: learned.grader, larfel: learned.fel });
      if (learned.svar.length) {
        stats.nyaSvar = await appendRules(env.MEJL_REGLER || RULES, learned.svar, { rubrik: SVAR_RUBRIK, om: SVAR_OM });
        // Listed in the next weekly report, so that a person sees what was saved.
        const tillagda = JSON.parse((await getState(db, "regler:tillagda")) || "[]");
        const datum = new Date().toISOString();
        await setState(db, "regler:tillagda", JSON.stringify([...tillagda, ...stats.nyaSvar.map((regel) => ({ regel, datum, kalla: "svar" }))].slice(-200)));
      }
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
    await remind({ db, env, log, append: async (raw) => (await live()).append("INBOX", raw) }).catch((e) => log(`Påminnelsen gick inte att lägga: ${e.message}`));

    // Where the inbox is right now. The key holds UIDVALIDITY: if the server renumbers the
    // folder, we start over from "now" instead of answering everything again.
    const info = await readFolder(await live(), "INBOX");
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

    // Mails that failed before, with the number of tries: { uid: n }. They are read again first.
    const omKey = `omforsok:${info.uidValidity}`;
    const om = JSON.parse((await getState(db, omKey)) || "{}");
    const saveOm = () => setState(db, omKey, JSON.stringify(om));
    // How many runs in a row the AI service has failed at each mail: { uid: n }.
    const stoppKey = `stopp:${info.uidValidity}`;
    const stopp = JSON.parse((await getState(db, stoppKey)) || "{}");
    const saveStopp = () => setState(db, stoppKey, JSON.stringify(stopp));
    const incoming = [];
    await readFolder(client, "INBOX", { after: Number(stored), limit: max, also: Object.keys(om).map(Number) }, async (m) => incoming.push(m));
    const gone = Object.keys(om).filter((uid) => !incoming.some((m) => m.uid === Number(uid)));
    if (gone.length) {
      for (const uid of gone) delete om[uid];
      await saveOm();
    }
    if (!incoming.length) return stats;

    const drafts = env.MEJL_UTKASTMAPP ? await ensureFolder(client, env.MEJL_UTKASTMAPP) : await findFolder(client, "\\Drafts");
    if (!drafts) throw new Error("Hittar ingen utkastmapp. Sätt MEJL_UTKASTMAPP.");
    const kunskap = await knowledge(env, { log });
    const missing = kunskap.kallor.filter((c) => !c.ok).length;
    if (missing) log(`${missing} av ${kunskap.kallor.length} källor på webben gick inte att hämta. Utkasten skrivs utan dem.`);
    const search = await makeSearch(db, env, { log, similarAnswered, ftsQuery });
    if (search.indexerade) log(`Sökningen på innebörd: ${search.indexerade} frågor indexerade nu, ${search.antal ?? 0} totalt.`);
    // Threads where a mail in the inbox is flagged are handled by a person: no drafts there.
    const flagged = await flaggedIds(client, "INBOX");

    let last = Number(stored);
    for (const { uid, flags, raw, mottaget } of incoming) {
      stats.nya++;
      let mejl;
      let placed = false;
      try {
        mejl = await parseMail(raw, { mapp: "INBOX", uid, riktning: "in", mottaget });
        // The agent's own weekly report is not a customer mail: keep it out of the archive.
        // Nor is a copy of the reply to it, which arrives here when it is sent to the mailbox itself.
        const eget = mejl.huvuden["x-mejlagenten"] || (await reportFor(db, mejl.svarPa));
        const inFlaggedThread = flags.has("\\Flagged") || [mejl.svarPa, ...mejl.references].some((id) => id && flagged.has(id));
        const skip = flags.has("\\Answered") || (!env.MEJL_PROV_SENASTE && (await hasReply(db, mejl))) ? "redan besvarat" : inFlaggedThread ? "flaggad tråd" : skipReason(mejl, { egna });
        const klart = await hasDraft(db, mejl.messageId);
        // A cheap first look: mail that needs no answer never reaches the bigger model, and salaries,
        // applications and authorities do not belong among the earlier answers. That goes for a mail
        // that a person has answered too, so it is sorted before it is archived.
        let sorted = null;
        let osorterat = false;
        if (sortModel && !eget && !klart && (!skip || skip === "redan besvarat" || skip === "flaggad tråd")) {
          sorted = await sort({ client: (ai ??= makeAi(env)), model: sortModel, regler: kunskap.regler, mejl }).catch((e) => {
            // Nothing else is asked about an answered mail, so an outage must stop the run here.
            if (skip && serviceFault(e)) throw e;
            return null;
          });
          osorterat = Boolean(skip) && !sorted;
        }
        // Remembered from an earlier try, when the sorting does not work this time.
        const kansligt = Boolean(sorted?.kansligt) || (await getState(db, sensitiveKey(mejl.messageId))) !== null;
        if (kansligt) {
          await setState(db, sensitiveKey(mejl.messageId), "1");
          await removeThreads(db, [mejl.messageId]);
        } else if (osorterat) {
          // Answered, and it could not be told whether it is sensitive: better to do without it.
          await removeThreads(db, [mejl.messageId]);
        } else if (!eget) await saveMail(db, [mejl]);
        if (skip || klart) {
          stats.hoppade++;
          const why = skip || "har redan ett utkast";
          stats.skal[why] = (stats.skal[why] ?? 0) + 1;
        } else if ((await unfinishedDraft(db, mejl.messageId)) && (await hasReplyTo(await live(), drafts, mejl.messageId))) {
          // The last run was stopped right after the draft was placed.
          await draftPlaced(db, mejl.messageId);
          stats.utkast++;
        } else {
          ai ??= makeAi(env);
          const tidigare = sorted && !sorted.svarBehovs ? [] : await search.find({ amne: mejl.amne, text: mejl.text, messageId: mejl.messageId });
          const trad = sorted && !sorted.svarBehovs ? [] : (await threadMails(db, [...mejl.references, mejl.svarPa])).filter((t) => t.message_id !== mejl.messageId);
          const svar = sorted && !sorted.svarBehovs
            ? { atgard: "hoppa_over", kategori: sorted.kategori, svar: "", skal: sorted.skal, modell: sortModel }
            : { ...(await writeDraft({ client: ai, model, kunskap, mejl, tidigare, trad })), modell: model };
          // Questions to the reviewer go in a box at the top; the text to the customer stays whole below it.
          const lagt = svar.atgard === "utkast" ? lagg(svar.svar) : { text: "", svar: "", fragor: [] };
          // Saved before it is placed, and marked afterwards. If the database is down no draft is
          // placed, and if the run is stopped in between the next one looks in the drafts folder.
          await saveDraft(db, { messageId: mejl.messageId, atgard: svar.atgard === "utkast" ? "paborjat" : svar.atgard, kategori: svar.kategori, modell: svar.modell, text: kansligt ? "" : svar.atgard === "utkast" ? lagt.svar : svar.svar, skal: svar.skal, kallor: tidigare.map((t) => t.id), fragor: kansligt ? [] : lagt.fragor });
          if (svar.atgard === "utkast") {
            await appendDraft(await live(), drafts, await composeReply({ fran, mejl, svar: lagt.text, signatur }));
            placed = true;
            stats.utkast++;
            await draftPlaced(db, mejl.messageId);
          } else {
            stats.hoppade++;
            const why = svar.modell === sortModel ? "sorteringen: inget svar väntas" : "modellen: inget svar väntas";
            stats.skal[why] = (stats.skal[why] ?? 0) + 1;
          }
          stats.kategorier[svar.kategori] = (stats.kategorier[svar.kategori] ?? 0) + 1;
        }
        if (om[uid]) {
          delete om[uid];
          await saveOm();
        }
        if (stopp[uid]) {
          delete stopp[uid];
          await saveStopp();
        }
      } catch (e) {
        const fault = placed ? "" : serviceFault(e);
        if (fault) {
          stopp[uid] = (stopp[uid] ?? 0) + 1;
          await saveStopp();
          if (fault === "konto" || stopp[uid] < MAX_STOPP) {
            throw new Error(`AI-tjänsten svarade med fel (${e.message}). Inget mejl har hoppats över: nästa körning fortsätter där den här slutade.`);
          }
        }
        // One broken mail must not stop the inbox. It is tried again in the next runs; if its draft
        // is in place, the next run sees that and only clears the mark.
        stats.fel++;
        om[uid] = (om[uid] ?? 0) + 1;
        const uppgiven = om[uid] >= MAX_FORSOK;
        if (uppgiven) {
          delete om[uid];
          delete stopp[uid];
          stats.uppgivna++;
          await saveStopp();
        }
        await saveOm();
        log(`Mejl med UID ${uid} gick inte att behandla: ${e.message}${uppgiven ? ` (försök ${MAX_FORSOK} av ${MAX_FORSOK}, provas inte igen)` : ""}`);
        if (mejl && !placed) await saveDraft(db, { messageId: mejl.messageId, atgard: "fel", kategori: "", modell: model, text: "", skal: String(e.message).slice(0, 300) }).catch(() => {});
      }
      if (uid > last) await setState(db, key, (last = uid));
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
    stats.fel ? `Mejl med fel provas igen i nästa körning${stats.uppgivna ? `, utom ${stats.uppgivna} som har provats ${MAX_FORSOK} gånger` : ""}.` : "",
    Object.keys(stats.kategorier).length ? `Kategorier:\n${list(stats.kategorier)}` : "",
    Object.keys(stats.skal).length ? `Hoppade över:\n${list(stats.skal)}` : "",
    stats.skickade || stats.jamforda || stats.larfel
      ? `Lärande: ${stats.skickade ?? 0} skickade svar lästa, ${stats.jamforda ?? 0} jämförda med utkastet${stats.larfel ? `, ${stats.larfel} väntar till nästa körning` : ""}${Object.keys(stats.grader ?? {}).length ? `\n${list(stats.grader)}` : ""}`
      : "",
    stats.rensade ? `Rensade ur arkivet (äldre än lagringstiden): ${stats.rensade}` : "",
    Object.keys(stats.forbrukning ?? {}).length ? `Anrop till AI-tjänsten:\n${Object.entries(stats.forbrukning).map(([m, u]) => `- ${m}: ${u.anrop}`).join("\n")}` : "",
    stats.nyaRegler?.length ? `Nya regler från svar på veckorapporten: ${stats.nyaRegler.length}` : "",
    stats.nyaSvar?.length ? `Sparade svar på agentens frågor: ${stats.nyaSvar.length}` : "",
  ].filter(Boolean).join("\n\n");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  run()
    .then(async (stats) => {
      const text = summary(stats);
      console.log(text);
      if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
      // The weekly report's own schedule was missed: put it in the inbox now.
      if (stats.rapportSaknas) {
        console.log("Veckorapporten har inte kommit den här veckan. Den läggs i inkorgen nu.");
        await report();
      }
      if (stats.fel) process.exit(1);
    })
    .catch((e) => {
      console.error(`Körningen stannade: ${e.message}`);
      process.exit(1);
    });
}
