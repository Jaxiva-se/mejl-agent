#!/usr/bin/env node
/*
  Lägger ett testutkast i varje utkastmapp i brevlådan, med mappens namn i ämnet, och skriver
  vilken mapp agenten själv använder. Så syns det vilken mapp e-postprogrammen räknar som
  utkast, och om Skicka fungerar där. Utkasten går till brevlådan själv: skickas ett hamnar det
  i den egna inkorgen, och agenten hoppar över det.
*/
import { connect, findFolder } from "./lib/imap.js";
import MailComposer from "nodemailer/lib/mail-composer/index.js";

const DRAFT_NAMES = /^(drafts|utkast)$/i;

export async function testDrafts({ env = process.env, log = console.log } = {}) {
  const client = connect(env);
  await client.connect();
  try {
    const folders = (await client.list()).filter((f) => f.specialUse === "\\Drafts" || DRAFT_NAMES.test(f.name));
    const used = env.MEJL_UTKASTMAPP || (await findFolder(client, "\\Drafts"));
    const brevlada = env.MEJL_IMAP_USER;
    const out = [];
    for (const [i, f] of folders.entries()) {
      const marked = f.specialUse === "\\Drafts";
      const raw = await new MailComposer({
        from: env.MEJL_FRAN || brevlada,
        to: brevlada,
        subject: `Test ${i + 1} från mejlagenten: mappen ${f.path}`,
        text: `Hej :)\n\nDet här är ett test från mejlagenten. Det ligger i mappen ${f.path}${marked ? ", som servern har markerat som utkastmapp" : ""}.\n\nSyns det i utkasten i Outlook? I webbmejlen? Prova att trycka Skicka: mejlet går bara till ${brevlada}.\n\nTa bort det när du är klar.`,
        headers: { "Auto-Submitted": "auto-generated", "X-Mejlagenten": "testutkast" },
      }).compile().build();
      await client.append(f.path, raw, ["\\Draft"]);
      out.push({ mapp: f.path, markerad: marked, anvands: f.path === used });
      log(`Test ${i + 1}: ${f.path}${marked ? " (serverns utkastmapp)" : ""}${f.path === used ? " (agenten lägger utkasten här)" : ""}`);
    }
    if (!folders.length) log("Hittade ingen utkastmapp.");
    return out;
  } finally {
    await client.logout().catch(() => {});
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  testDrafts().catch((e) => {
    console.error(`Testet stannade: ${e.message}`);
    process.exit(1);
  });
}
