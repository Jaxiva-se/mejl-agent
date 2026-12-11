#!/usr/bin/env node
/*
  Larmet: när en körning stannar lägger flödet ett kort mejl i brevlådans inkorg med länken till
  körningen, så att den som sköter mejlen märker det utan att titta i GitHub. Mejlet innehåller
  bara läget och länken, aldrig innehåll ur brevlådan.

  Går det inte att nå brevlådan (fel lösenord, servern nere) går larmet inte heller fram: då
  syns felet bara i GitHub, som mejlar repots ägare om misslyckade körningar.
*/
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { connect } from "./lib/imap.js";

export async function composeAlarm({ till, fran, lage, brevlada, lank, now = new Date(), amne, rader }) {
  const text = rader ? rader.join("\n") : [
    `Mejlagenten stannade i läget ${lage}${brevlada ? ` för brevlådan ${brevlada}` : ""}.`,
    "",
    "Inga nya utkast skrivs förrän felet är rättat. Ingenting har skickats.",
    "",
    `Se vad som hände: ${lank}`,
    "",
    "Nästa körning försöker igen av sig själv. Kommer det här mejlet flera gånger i rad behöver någon titta.",
  ].join("\n");
  const message = new MailComposer({
    from: fran,
    to: till,
    subject: amne || `Mejlagenten stannade (${lage})`,
    text,
    date: now,
    headers: { "Auto-Submitted": "auto-generated", "X-Mejlagenten": "larm" },
  });
  return message.compile().build();
}

export async function alarm({ env = process.env, log = console.log, amne, rader } = {}) {
  const till = env.MEJL_IMAP_USER;
  // On your own server there is no run page: the log there, or MEJL_LARM_LANK if set.
  const lank = env.GITHUB_RUN_ID
    ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
    : env.MEJL_LARM_LANK || "loggen på servern där agenten körs";
  const raw = await composeAlarm({ till, fran: env.MEJL_FRAN || till, lage: env.LAGE || "kor", brevlada: env.BREVLADA, lank, amne, rader });
  const client = connect(env);
  await client.connect();
  try {
    await client.append("INBOX", raw);
  } finally {
    await client.logout().catch(() => {});
  }
  log("Larmet ligger i inkorgen.");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  alarm().catch((e) => {
    console.error(`Larmet gick inte fram: ${e.message}`);
    process.exit(1);
  });
}
