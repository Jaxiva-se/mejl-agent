/* Importen av historiken, mapparna, gallringen och kontrollen. */
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { CITAT, open, similarAnswered } from "../lib/db.js";
import { connect, readFolder } from "../lib/imap.js";
import { importAll, listFolders } from "../importera.mjs";
import { run } from "../kor.mjs";
import { fakeAi, msg, setup, storage } from "./hjalp.mjs";

test("importen läser inkorg och skickat, och parar ihop fråga och svar", async (t) => {
  const { env } = await setup(t);
  const log = [];
  const result = await importAll({ env, log: (l) => log.push(l) });
  assert.deepEqual(result, { in: { lasta: 3, olasbara: 0 }, ut: { lasta: 2, olasbara: 0 }, besvarade: 2, franCitat: 0 });
  assert.ok(!log.join("\n").includes("@"), "loggen får inte innehålla adresser");

  // Running it again fetches nothing: what is archived is skipped.
  const again = [];
  assert.deepEqual(await importAll({ env, log: (l) => again.push(l) }), { in: { lasta: 0, olasbara: 0 }, ut: { lasta: 0, olasbara: 0 }, besvarade: 2, franCitat: 0 });
  assert.equal(again[0], "Inkorgen: 0 mejl lästa, 3 fanns redan");

  // If the server renumbers the folder, everything is read again, and nothing is stored twice.
  const db0 = await open(env);
  await db0.query("UPDATE lage SET varde = 'annan' WHERE nyckel = 'import:INBOX'");
  await db0.close();
  assert.equal((await importAll({ env, log: () => {} })).in.lasta, 3);
  const db = await open(env);
  t.after(() => db.close());
  assert.equal((await db.query("SELECT COUNT(*) AS n FROM mejl"))[0].n, 5);
  assert.equal((await db.query("SELECT COUNT(*) AS n FROM mejl_fts"))[0].n, 5);

  const hits = await similarAnswered(db, '"byta" OR "kurs" OR "salsa"');
  assert.equal(hits.length, 1, "bara frågor som fått svar, inte den obesvarade om salsa");
  assert.equal(hits[0].amne, "Byta kurs");
  assert.match(hits[0].svar, /^Hej Anna,\n\nDet går bra att byta kurs/);
  assert.doesNotMatch(hits[0].svar, /skrev Anna Berg/, "det citerade ska vara borta");
  assert.deepEqual(await similarAnswered(db, ""), []);
});

test("mappen hämtas i omgångar, i UID-ordning, och hoppar över det som redan finns", async (t) => {
  const { client } = await setup(t);
  const seen = [];
  const info = await readFolder(client, "INBOX", { chunk: 2, skip: new Set([2]) }, async ({ uid }, p) => seen.push([uid, p.klara, p.totalt]));
  assert.equal(info.antal, 2);
  assert.deepEqual(seen, [[1, 2, 2], [3, 2, 2]]);
  const all = [];
  await readFolder(client, "INBOX", { chunk: 2 }, async ({ uid }, p) => all.push([uid, p.klara]));
  assert.deepEqual(all, [[1, 2], [2, 2], [3, 3]]);
});

test("importen: frågor i andra mappar räknas, och raderade frågor tas ur citatet", async (t) => {
  // Like a real mailbox: the inbox is almost empty, questions were moved to an archive folder
  // or deleted, and the trash is not read.
  const { env } = await setup(t, {
    INBOX: { messages: [] },
    "INBOX.": {
      separator: ".",
      folders: {
        Arkiv: {
          messages: [
            msg(["From: Anna <anna@example.com>", "Subject: Byta kurs", "Message-ID: <a1@example.com>", "Date: Mon, 5 Oct 2026 09:00:00 +0200"], "Kan jag byta från balett till salsa?"),
            // A copy of our own mail filed here counts as ours.
            msg(["From: info@exempel.se", "To: x@example.com", "Subject: Info", "Message-ID: <own@exempel.se>", "Date: Mon, 5 Oct 2026 10:00:00 +0200"], "Hej, här kommer schemat."),
          ],
        },
        Trash: {
          messages: [msg(["From: Spam <s@example.com>", "Subject: Köp", "Message-ID: <t1@example.com>"], "Köp nu")],
          folders: { Gammalt: { messages: [msg(["From: G <g@example.com>", "Subject: G", "Message-ID: <x5@example.com>"], "Gammalt")] } },
        },
        // Never read: listed in MEJL_UTESLUT (with what is inside it), deleted, private, inside the trash.
        Loner: {
          messages: [msg(["From: Lärare <l@example.com>", "Subject: Lön", "Message-ID: <x1@example.com>"], "Min lön")],
          folders: { Gamla: { messages: [msg(["From: Lärare <l@example.com>", "Subject: Lön", "Message-ID: <x2@example.com>"], "Gammal lön")] } },
        },
        Raderat: { messages: [msg(["From: R <r@example.com>", "Subject: R", "Message-ID: <x3@example.com>"], "Raderat")] },
        Privat: { messages: [msg(["From: P <p@example.com>", "Subject: P", "Message-ID: <x4@example.com>"], "Privat")] },
        // An old sent folder from another mail program counts as ours.
        "Sent Items": { messages: [msg(["From: Kontoret <kontor@exempel.se>", "To: dan@example.com", "Subject: Re: Parkering", "Message-ID: <s4@exempel.se>", "In-Reply-To: <p9@example.com>"], "Hej Dan,\n\nParkera på gatan.\n\nDen 1 okt. 2026 kl. 09:00 skrev Dan <dan@example.com>:\n> Var parkerar man?")] },
        Sent: {
          messages: [
            msg(["From: info@exempel.se", "To: anna@example.com", "Subject: Re: Byta kurs", "Message-ID: <s1@exempel.se>", "In-Reply-To: <a1@example.com>", "Date: Mon, 5 Oct 2026 11:00:00 +0200"], "Hej Anna,\n\nDet går bra i mån av plats.\n\nDen 5 okt. 2026 kl. 09:00 skrev Anna <anna@example.com>:\n> Kan jag byta från balett till salsa?"),
            msg(["From: info@exempel.se", "To: bo@example.com", "Subject: SV: Återbetalning", "Message-ID: <s2@exempel.se>", "In-Reply-To: <gone@example.com>", "Date: Tue, 6 Oct 2026 11:00:00 +0200"], "Hej Bo,\n\nPengarna betalas tillbaka före kursstart.\n\nFrån: Bo <bo@example.com>\nSkickat: den 6 oktober 2026 09:00\nTill: info@exempel.se\nÄmne: Återbetalning\n\nKan jag få pengarna tillbaka för vårens kurs?"),
            msg(["From: info@exempel.se", "To: c@example.com", "Subject: Hej", "Message-ID: <s3@exempel.se>"], "Ett mejl vi skrev själva, utan citat."),
          ],
        },
        Drafts: {},
      },
    },
  });
  env.MEJL_UTESLUT = "Loner, INBOX.Finns inte";
  // The folder list reads no mail and needs no database.
  const shown = [];
  const rows = await listFolders({ env: { ...env, MEJL_DB: "/finns/inte" }, log: (l) => shown.push(l) });
  const lage = Object.fromEntries(rows.map((r) => [r.mapp, `${r.lage} ${r.antal}`]));
  assert.equal(lage["INBOX.Arkiv"], "läses 2");
  assert.equal(lage["INBOX.Loner"], "läses aldrig 1");
  assert.equal(lage["INBOX.Loner.Gamla"], "läses aldrig 1");
  assert.equal(lage["INBOX.Privat"], "läses aldrig 1");
  assert.equal(lage["INBOX.Sent Items"], "skickat 1");
  assert.equal(shown.at(-1), "Läses: 2 mejl, skickat: 4, läses aldrig: 6");
  assert.ok(!shown.join("\n").includes("@"), "inga adresser i listan");

  const log = [];
  const result = await importAll({ env, log: (l) => log.push(l) });
  assert.deepEqual(result, { in: { lasta: 1, olasbara: 0 }, ut: { lasta: 5, olasbara: 0 }, besvarade: 3, franCitat: 2 });
  assert.deepEqual(log, [
    "Läses aldrig: Loner, INBOX.Finns inte",
    "Inkorgen: 0 mejl lästa",
    "INBOX.Arkiv: 2 mejl lästa",
    "Skickat: 3 mejl lästa",
    "INBOX.Sent Items: 1 mejl lästa",
    "Frågor med svar i arkivet: 3, varav 2 hämtade ur citatet i svaret",
  ]);
  const never = await (await open(env)).query("SELECT COUNT(*) AS n FROM mejl WHERE message_id LIKE 'x%'");
  assert.equal(never[0].n, 0, "löner, raderat, privat och papperskorgen läses aldrig");

  const db = await open(env);
  t.after(() => db.close());
  const [q] = await db.query("SELECT * FROM mejl WHERE mapp = ?", [CITAT]);
  assert.deepEqual({ id: q.message_id, fran: q.fran, amne: q.amne, text: q.text, riktning: q.riktning }, { id: "gone@example.com", fran: "bo@example.com", amne: "Återbetalning", text: "Kan jag få pengarna tillbaka för vårens kurs?", riktning: "in" });
  const [hit] = await similarAnswered(db, '"pengarna" OR "tillbaka"');
  assert.match(hit.fraga, /^Kan jag få pengarna/);
  assert.match(hit.svar, /^Hej Bo,\n\nPengarna betalas tillbaka före kursstart\.$/);
  assert.equal((await db.query("SELECT COUNT(*) AS n FROM mejl WHERE message_id = 't1@example.com'"))[0].n, 0, "papperskorgen läses inte");
  assert.equal((await db.query("SELECT riktning FROM mejl WHERE message_id = 'own@exempel.se'"))[0].riktning, "ut");

  // If the real question turns up later, it takes the quote's place, searchable once.
  const { saveMail } = await import("../lib/db.js");
  await saveMail(db, [{ messageId: "gone@example.com", svarPa: "", riktning: "in", mapp: "INBOX", uid: 9, fran: "bo@example.com", till: "info@exempel.se", amne: "Återbetalning", datum: "2026-10-06T07:00:00.000Z", text: "Kan jag få pengarna tillbaka för vårens kurs? Mvh Bo" }]);
  assert.deepEqual((await db.query("SELECT mapp FROM mejl WHERE message_id = 'gone@example.com'")).map((r) => r.mapp), ["INBOX"]);
  assert.equal((await db.query("SELECT COUNT(*) AS n FROM mejl_fts WHERE mejl_fts MATCH '\"pengarna\"'"))[0].n, 2, "frågan och svaret, inte citatet också");
});

test("importen: bryts anslutningen kopplar den upp igen och fortsätter, och en ny körning tar vid", async (t) => {
  const { env } = await setup(t);
  env.MEJL_VANTA_MS = "0";
  // The first connection is closed by the "server" while the inbox is being fetched.
  let made = 0;
  const flaky = (e) => {
    const c = connect(e);
    if (++made === 1) {
      const fetch = c.fetch.bind(c);
      c.fetch = async function* (...args) {
        let n = 0;
        for await (const m of fetch(...args)) {
          if (++n === 2) c.close();
          yield m;
        }
      };
    }
    return c;
  };
  const log = [];
  const result = await importAll({ env, log: (l) => log.push(l), connectTo: flaky });
  assert.equal(made, 2, "en ny anslutning");
  assert.ok(log.includes("Inkorgen: anslutningen bröts, kopplar upp igen (1 av 5)"));
  assert.deepEqual(result, { in: { lasta: 3, olasbara: 0 }, ut: { lasta: 2, olasbara: 0 }, besvarade: 2, franCitat: 0 });

  // A run that stopped halfway is picked up by the next: the mark is set before reading.
  const db = await open(env);
  await db.query("DELETE FROM mejl_fts WHERE rowid IN (SELECT id FROM mejl WHERE message_id = 'q3@example.com')");
  await db.query("DELETE FROM mejl WHERE message_id = 'q3@example.com'");
  await db.close();
  const again = [];
  await importAll({ env, log: (l) => again.push(l) });
  assert.equal(again[0], "Inkorgen: 1 mejl lästa, 2 fanns redan");
});

test("mallar hamnar i underlaget, och gamla mejl rensas efter lagringstiden", async (t) => {
  const { env, client } = await setup(t);
  const { mkdir, writeFile } = await import("node:fs/promises");
  await mkdir(env.MEJL_MALLAR, { recursive: true });
  await writeFile(path.join(env.MEJL_MALLAR, "friskvard.md"), "# Friskvård\nVi tar emot Epassi. Välj faktura när du bokar.");
  const { knowledge } = await import("../lib/kunskap.js");
  const k = await knowledge(env);
  assert.match(k.text, /# Mallar\n[\s\S]*<mall fil="friskvard.md">\n# Friskvård\nVi tar emot Epassi/);
  assert.equal(k.regler, "## Ton\n- Hälsa med Hej.");

  // The fixture mail is from October 2026: with a retention of one day, everything old goes.
  await importAll({ env, log: () => {} });
  env.MEJL_SPARA_DAGAR = "1";
  const stats = await run({ env, ai: fakeAi({}), log: () => {} });
  assert.equal(stats.rensade, 5);
  const db = await open(env);
  t.after(() => db.close());
  assert.equal((await db.query("SELECT COUNT(*) AS n FROM mejl"))[0].n, 0);
  assert.equal((await db.query("SELECT COUNT(*) AS n FROM mejl_fts"))[0].n, 0);
  // Once a day only.
  assert.equal((await run({ env, ai: fakeAi({}), log: () => {} })).rensade, 0);
});

test("kontrollen: bockar för det som fungerar, kryss för det som saknas, aldrig några värden", async (t) => {
  const { env } = await setup(t);
  const { check } = await import("../kontroll.mjs");
  const ai = { models: { async retrieve(m) { if (m === "claude-haiku-5-5") { const e = new Error("not found"); e.status = 404; throw e; } return { id: m }; } } };
  const log = [];
  const { failed } = await check({ env: { ...env, MEJL_SORTERA_MODELL: "claude-haiku-5-5", MEJL_SIGNATUR_FIL: "/finns/inte" }, ai, log: (l) => log.push(l) });
  const text = log.join("\n");
  assert.match(text, /^✗ Secrets saknas: ANTHROPIC_API_KEY$/m);
  assert.match(text, /^✓ Inloggningen i brevlådan fungerar$/m);
  assert.match(text, /^✓ Skickat: INBOX\.Sent$/m);
  assert.match(text, /^✓ Utkasten läggs i: INBOX\.Drafts\./m);
  assert.match(text, /^✓ Databasen svarar \(fil\), arkivet har 0 mejl$/m);
  assert.match(text, /^! Databasen är filen /m);
  assert.match(text, /^✓ Claude: nyckeln fungerar och modellen claude-sonnet-5-5 finns$/m);
  assert.match(text, /^✗ Claude, modellen claude-haiku-5-5: not found$/m);
  assert.match(text, /^! Ingen signatur/m);
  assert.equal(failed, 2);
  assert.ok(!text.includes("testpass"), "lösenordet syns aldrig");
});

test("importen: svar i skickat på mejl från en utesluten mapp läses inte in", async (t) => {
  const store = storage();
  store["INBOX."].folders.Personal = { messages: [msg(["From: lon@example.com", "Subject: Lön", "Message-ID: <hemlig@example.com>", "Date: Mon, 5 Oct 2026 09:00:00 +0200"], "Min lön är fel")] };
  store["INBOX."].folders.Sent.messages.push(msg(["From: info@exempel.se", "To: lon@example.com", "Subject: Re: Lön", "Message-ID: <s9@exempel.se>", "In-Reply-To: <hemlig@example.com>", "Date: Mon, 5 Oct 2026 10:00:00 +0200"], "Vi rättar lönen.\n\nDen 5 okt. 2026 kl. 09:00 skrev Lon:\n> Min lön är fel"));
  const { env, client } = await setup(t, store);
  env.MEJL_UTESLUT = "Personal";
  await importAll({ env, log: () => {} });
  // The same for answers sent after the import.
  await run({ env, ai: fakeAi({}), log: () => {} });
  await client.append("INBOX.Sent", "From: info@exempel.se\r\nTo: lon@example.com\r\nSubject: Re: Lön\r\nMessage-ID: <s10@exempel.se>\r\nIn-Reply-To: <hemlig@example.com>\r\n\r\nNu är lönen rättad.\r\n");
  assert.equal((await run({ env, ai: fakeAi({}), log: () => {} })).skickade, 0);
  const db = await open(env);
  t.after(() => db.close());
  assert.equal((await db.query("SELECT varde FROM lage WHERE nyckel LIKE 'skickat:%'"))[0].varde, "4", "svaret är läst, men inte sparat");
  assert.equal((await db.query("SELECT COUNT(*) AS n FROM mejl WHERE text LIKE '%lön%'"))[0].n, 0);
});

test("larmet: samma fel ger ett mejl om dagen", async (t) => {
  const { env, client } = await setup(t);
  const { alarm } = await import("../larm.mjs");
  const say = { env: { ...env, LAGE: "kor" }, log: () => {} };
  await alarm(say);
  await alarm(say);
  await alarm({ ...say, amne: "Mejlagenten: något annat", rader: ["x"] });
  await client.noop();
  assert.equal((await client.status("INBOX", { messages: true })).messages, 5);
});

test("körningen: flyttas en fråga till en utesluten mapp lämnar den arkivet när den besvaras", async (t) => {
  const { env, client } = await setup(t);
  env.MEJL_UTESLUT = "Personal";
  const svar = fakeAi({ atgard: "utkast", kategori: "x", svar: "Hej! Ja.", skal: "x" });
  await run({ env, ai: svar, log: () => {} });
  const mejl = "From: lon@example.com\r\nSubject: Lön\r\nMessage-ID: <fl1@example.com>\r\n\r\nMin lön är fel\r\n";
  await client.append("INBOX", mejl);
  await run({ env, ai: svar, log: () => {} });
  await client.mailboxCreate("INBOX.Personal");
  await client.append("INBOX.Personal", mejl);
  await client.append("INBOX.Sent", "From: info@exempel.se\r\nTo: lon@example.com\r\nSubject: Re: Lön\r\nMessage-ID: <fl2@exempel.se>\r\nIn-Reply-To: <fl1@example.com>\r\n\r\nLönen rättas.\r\n");
  await run({ env, ai: svar, log: () => {} });
  const db = await open(env);
  t.after(() => db.close());
  assert.equal((await db.query("SELECT COUNT(*) AS n FROM mejl WHERE message_id LIKE 'fl%'"))[0].n, 0);
});
