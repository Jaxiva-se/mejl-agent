#!/usr/bin/env node
/*
  Kontrollerar att allt är på plats innan import och körning: secrets, brevlådan och dess
  mappar, databasen, nyckeln till Claude och modellerna, signaturen, kunskapen och reglerna.
  Skriver en rad per kontroll, aldrig några värden. Avslutar med fel om något måste rättas.
*/
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { databaseKind, open } from "./lib/db.js";
import { aiKeyName, aiName, makeAi, models } from "./lib/ai.js";
import { connect, findFolder } from "./lib/imap.js";
import { knowledge } from "./lib/kunskap.js";
import { embedder, vectorModel } from "./lib/vektor.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
/** The secrets this setup needs: the mailbox, the database that is chosen and the AI service's key. */
export function neededSecrets(env) {
  const db = { d1: ["MEJL_D1_DATABASE_ID", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"], mysql: ["MEJL_DATABAS_URL"], postgres: ["MEJL_DATABAS_URL"], sqlserver: ["MEJL_DATABAS_URL"], fil: [] };
  let kind = "fil";
  try {
    kind = databaseKind(env);
  } catch {}
  let key = "ANTHROPIC_API_KEY";
  try {
    key = aiKeyName(env);
  } catch {}
  return ["MEJL_IMAP_HOST", "MEJL_IMAP_USER", "MEJL_IMAP_PASSWORD", key, ...db[kind]];
}

export async function check({ env = process.env, ai, log = console.log, ...deps } = {}) {
  const rows = [];
  const ok = (text) => rows.push({ ok: true, text });
  const bad = (text) => rows.push({ ok: false, text });
  const warn = (text) => rows.push({ ok: true, varning: true, text });

  const missing = neededSecrets(env).filter((k) => !env[k]);
  if (missing.length) bad(`Secrets saknas: ${missing.join(", ")}`);
  else ok("Alla secrets finns");

  // The mailbox and its folders.
  if (env.MEJL_IMAP_HOST && env.MEJL_IMAP_USER && env.MEJL_IMAP_PASSWORD) {
    const client = connect(env);
    try {
      await client.connect();
      ok("Inloggningen i brevlådan fungerar");
      const status = await client.status("INBOX", { messages: true });
      ok(`Inkorgen har ${status.messages} mejl`);
      const sent = env.MEJL_SKICKATMAPP || (await findFolder(client, "\\Sent"));
      if (sent) ok(`Skickat: ${sent}`);
      else bad("Hittar ingen mapp för skickat. Sätt MEJL_SKICKATMAPP.");
      const drafts = await findFolder(client, "\\Drafts");
      if (env.MEJL_UTKASTMAPP) warn(`MEJL_UTKASTMAPP är satt till ${env.MEJL_UTKASTMAPP}. Outlook och webbmejl skickar inte utkast från en vanlig mapp. Ta bort variabeln om det inte är brevlådans utkastmapp.`);
      else if (drafts) ok(`Utkasten läggs i: ${drafts}. Kör läget testutkast och kontrollera i e-postprogrammen.`);
      else bad("Hittar ingen utkastmapp.");
    } catch (e) {
      bad(`Brevlådan: ${e.message}`);
    } finally {
      await client.logout().catch(() => {});
    }
  }

  // The database.
  try {
    const db = await open(env);
    const [r] = await db.query("SELECT COUNT(*) AS n FROM mejl");
    await db.close();
    ok(`Databasen svarar (${db.namn}), arkivet har ${r?.n ?? 0} mejl`);
    // On GitHub the computer is wiped after each run, so a file would lose the archive.
    if (db.namn === "fil" && env.GITHUB_ACTIONS === "true") bad("Databasen är en fil, och den försvinner efter varje körning på GitHub. Välj d1, mysql, postgres eller sqlserver med MEJL_DATABAS.");
    else if (db.namn === "fil") warn(`Databasen är filen ${env.MEJL_DB || ".mejl.sqlite"}. Ta säkerhetskopior av den.`);
  } catch (e) {
    bad(`Databasen: ${e.message}`);
  }

  // The AI service: the key and the models.
  if (env[aiKeyName(env)] || ai) {
    const namn = aiName(env);
    try {
      const client = ai ?? makeAi(env);
      const { main, sort } = models(env);
      for (const m of [...new Set([main, sort].filter(Boolean))]) {
        try {
          await client.models.retrieve(m);
          ok(`${namn}: nyckeln fungerar och modellen ${m} finns`);
        } catch (e) {
          bad(`${namn}, modellen ${m}: ${e.status === 401 ? "nyckeln fungerar inte" : e.message}`);
        }
      }
    } catch (e) {
      bad(`${namn}: ${e.message}`);
    }
  }

  // Meaning search, when it is on.
  if (env.MEJL_VEKTOR && env.MEJL_VEKTOR !== "av") {
    try {
      const modell = vectorModel(env);
      const [v] = await (deps.embed ?? embedder(env).embed)(["prov"]);
      if (v?.length) ok(`Sökningen på innebörd fungerar (${modell}, ${v.length} dimensioner)`);
      else bad("Sökningen på innebörd gav inget svar");
    } catch (e) {
      const cf = ["på", "cloudflare"].includes(env.MEJL_VEKTOR) ? ". Cloudflare-nyckeln behöver Workers AI: Read" : "";
      bad(`Sökningen på innebörd: ${e.message}${cf}`);
    }
  }

  // Signature, knowledge and rules.
  const sig = (await readFile(env.MEJL_SIGNATUR_FIL || path.join(ROOT, "signatur.txt"), "utf8").catch(() => "")).trim();
  if (sig) ok("Signaturen finns");
  else warn("Ingen signatur: skriv den i signatur.txt");
  const k = await knowledge(env);
  if (!k.namn || k.namn.includes("[[FRÅGA")) warn("Kunskapen saknar verksamhetens namn som första rubrik");
  const open_ = (k.text.match(/\[\[FRÅGA/g) ?? []).length;
  if (open_) warn(`Kunskapen och reglerna har ${open_} obesvarade [[FRÅGA]]. Agenten frågar granskaren där.`);
  else ok("Kunskapen har inga obesvarade frågor");
  if (!k.regler || !/^- /m.test(k.regler)) warn("regler.md har inga regler än");
  for (const c of k.kallor) {
    if (c.ok) ok(`Källan ${c.url} gick att hämta`);
    else warn(`Källan ${c.url} gick inte att hämta (${c.fel})`);
  }

  for (const r of rows) log(`${r.ok ? (r.varning ? "!" : "✓") : "✗"} ${r.text}`);
  const failed = rows.filter((r) => !r.ok).length;
  log(failed ? `${failed} att rätta innan agenten kan köra.` : "Allt som måste fungera fungerar.");
  return { rows, failed };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  check()
    .then(({ failed }) => process.exit(failed ? 1 : 0))
    .catch((e) => {
      console.error(`Kontrollen stannade: ${e.message}`);
      process.exit(1);
    });
}
