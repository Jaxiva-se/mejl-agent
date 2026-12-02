#!/usr/bin/env node
/*
  Kontrollerar att allt är på plats innan import och körning: secrets, brevlådan och dess
  mappar, databasen, nyckeln till Claude och modellerna, signaturen, kunskapen och reglerna.
  Skriver en rad per kontroll, aldrig några värden. Avslutar med fel om något måste rättas.
*/
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { open } from "./lib/db.js";
import { connect, findFolder } from "./lib/imap.js";
import { anthropic } from "./lib/claude.js";
import { knowledge } from "./lib/kunskap.js";
import { workersAi } from "./lib/vektor.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SECRETS = ["MEJL_IMAP_HOST", "MEJL_IMAP_USER", "MEJL_IMAP_PASSWORD", "ANTHROPIC_API_KEY", "MEJL_D1_DATABASE_ID", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"];

export async function check({ env = process.env, ai, log = console.log, ...deps } = {}) {
  const rows = [];
  const ok = (text) => rows.push({ ok: true, text });
  const bad = (text) => rows.push({ ok: false, text });
  const warn = (text) => rows.push({ ok: true, varning: true, text });

  const missing = SECRETS.filter((k) => !env[k]);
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
    if (db.namn !== "d1") warn("Ingen D1-databas: arkivet hamnar i en lokal fil.");
  } catch (e) {
    bad(`Databasen: ${e.message}`);
  }

  // Claude: the key and both models.
  if (env.ANTHROPIC_API_KEY || ai) {
    const client = ai ?? anthropic(env);
    const models = [env.CLAUDE_MODEL || "claude-sonnet-5-5", ...(env.MEJL_SORTERA_MODELL === "av" ? [] : [env.MEJL_SORTERA_MODELL || "claude-haiku-5-5"])];
    for (const m of models) {
      try {
        await client.models.retrieve(m);
        ok(`Claude: nyckeln fungerar och modellen ${m} finns`);
      } catch (e) {
        bad(`Claude, modellen ${m}: ${e.status === 401 ? "nyckeln fungerar inte" : e.message}`);
      }
    }
  }

  // Meaning search, when it is on.
  if (env.MEJL_VEKTOR === "på") {
    try {
      const [v] = await (deps.embed ?? workersAi({ accountId: env.CLOUDFLARE_ACCOUNT_ID, token: env.CLOUDFLARE_API_TOKEN }))(["prov"]);
      if (v?.length) ok(`Sökningen på innebörd fungerar (${v.length} dimensioner)`);
      else bad("Sökningen på innebörd gav inget svar");
    } catch (e) {
      bad(`Sökningen på innebörd: ${e.message}. Cloudflare-nyckeln behöver Workers AI: Read`);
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
