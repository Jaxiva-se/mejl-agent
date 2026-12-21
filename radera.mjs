#!/usr/bin/env node
/*
  Raderar en person ur arkivet: alla mejl från och till en adress, svaren på dem, och de utkast,
  lärdomar, provsvar och vektorer som hör till. Adressen läses ur MEJL_RADERA, så att den aldrig
  syns i en logg eller ett kommando. På GitHub: lägg den som secret, kör läget radera, ta bort den.

  Brevlådan rörs inte: ta bort mejlen där också, annars läser nästa import in dem igen. Nämns
  personen i någon annans mejl hittas det inte här.

  Skriver bara antal.
*/
import { erasePerson, open } from "./lib/db.js";

export async function erase({ env = process.env, log = console.log } = {}) {
  if (!env.MEJL_RADERA) throw new Error("MEJL_RADERA saknas: lägg in adressen som ska raderas");
  const db = await open(env);
  try {
    const n = await erasePerson(db, env.MEJL_RADERA, { egna: [env.MEJL_IMAP_USER, ...(env.MEJL_EGNA || "").split(",")].filter(Boolean) });
    log(`Raderade ur arkivet: ${n} mejl, med utkast och lärdomar. Ta bort dem i brevlådan också.`);
    return n;
  } finally {
    await db.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  erase().catch((e) => {
    console.error(`Raderingen stannade: ${e.message}`);
    process.exit(1);
  });
}
