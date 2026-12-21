/*
  Samma flöde mot varje databas. Filen körs alltid; MySQL/MariaDB, Postgres och SQL Server när
  det finns en testdatabas att tömma:

    MEJL_TEST_MYSQL_URL=mysql://mejl:mejl@127.0.0.1:3307/mejl
    MEJL_TEST_POSTGRES_URL=postgres://postgres@127.0.0.1:5433/mejl
    MEJL_TEST_SQLSERVER_URL=sqlserver://sa:lösenord@127.0.0.1:1433/mejl

  Testet tar bort mejlagentens tabeller i den databasen först.
*/
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { CITAT, databaseKind, erasePerson, getState, hasDraft, hasReply, maxUid, open, prune, removeMails, saveDraft, saveMail, saveUsage, sensitiveIds, setState, similarAnswered, threadMails, translate } from "../lib/db.js";
import { ftsQuery } from "../lib/text.js";
import { collect } from "../lib/rapport.js";
import { sample } from "../provbank.mjs";
import { indexArchive, loadVectors } from "../lib/vektor.js";

const TABLES = ["mejl_fts", "mejl", "utkast", "lage", "forbrukning", "larande", "vektor", "provbank"];

async function fresh(env) {
  if (env.MEJL_DATABAS === "fil") return;
  const db = await open(env);
  for (const t of TABLES) await db.query(`DROP TABLE IF EXISTS ${t}`).catch(() => {});
  await db.close();
}

const mail = (id, riktning, datum, text, extra = {}) => ({ messageId: id, svarPa: "", riktning, mapp: riktning === "in" ? "INBOX" : "Sent", uid: 1, fran: "kund@example.com", till: "info@example.com", amne: "Byte av kurs", datum, text, ...extra });

const targets = [
  { namn: "fil", env: async () => ({ MEJL_DATABAS: "fil", MEJL_DB: path.join(await mkdtemp(path.join(tmpdir(), "db-")), "a.sqlite") }) },
  { namn: "mysql", url: process.env.MEJL_TEST_MYSQL_URL, env: async () => ({ MEJL_DATABAS: "mysql", MEJL_DATABAS_URL: process.env.MEJL_TEST_MYSQL_URL }) },
  { namn: "postgres", url: process.env.MEJL_TEST_POSTGRES_URL, env: async () => ({ MEJL_DATABAS: "postgres", MEJL_DATABAS_URL: process.env.MEJL_TEST_POSTGRES_URL }) },
  { namn: "sqlserver", url: process.env.MEJL_TEST_SQLSERVER_URL, env: async () => ({ MEJL_DATABAS: "sqlserver", MEJL_DATABAS_URL: process.env.MEJL_TEST_SQLSERVER_URL }) },
];

for (const target of targets) {
  test(`databasen ${target.namn}: arkiv, sökning, läge, förbrukning, gallring och vektorer`, { skip: target.namn !== "fil" && !target.url && `sätt MEJL_TEST_${target.namn.toUpperCase()}_URL` }, async () => {
    const env = await target.env();
    await fresh(env);
    let db = await open(env);
    try {
      await saveMail(db, [
        mail("q1@x", "in", "2025-01-10T10:00:00Z", "Hej, kan jag få pengarna tillbaka för salsakursen? Jag är sjuk.", { uid: 4294967000 }),
        mail("a1@x", "ut", "2025-01-11T10:00:00Z", "Hej! Vid sjukdom gäller villkoren, skicka läkarintyg.", { svarPa: "q1@x", mapp: "Sent" }),
        // An answer whose question is gone: the quote stands in for it.
        mail("a2@x", "ut", "2025-02-11T10:00:00Z", "Hej! Byte går bra i mån av plats.", { svarPa: "q2@x", citat: "Kan jag byta från salsa till bachata på torsdagar?" }),
        mail("q3@x", "in", "2025-03-01T10:00:00Z", "Åäö: får jag byta grupp på måndagar?", { amne: "Byte" }),
      ]);
      // Twice is fine.
      await saveMail(db, [mail("q1@x", "in", "2025-01-10T10:00:00Z", "dubblett")]);
      assert.equal((await db.query("SELECT COUNT(*) AS n FROM mejl"))[0].n, 5, "fyra mejl och citatet");
      assert.equal(await maxUid(db, "INBOX"), 4294967000);

      const hits = await similarAnswered(db, ftsQuery("pengarna tillbaka sjuk salsakursen"), { fore: "9999" });
      assert.equal(hits.length, 1);
      assert.match(hits[0].svar, /läkarintyg/);
      const quoted = await similarAnswered(db, ftsQuery("byta bachata torsdagar"));
      assert.equal(quoted[0].fraga, "Kan jag byta från salsa till bachata på torsdagar?");
      // The answer must be older than the cutoff.
      assert.equal((await similarAnswered(db, ftsQuery("pengarna tillbaka"), { fore: "2025-01-11" })).length, 0);
      // The real question replaces the quote.
      await saveMail(db, [mail("q2@x", "in", "2025-02-10T10:00:00Z", "Kan jag byta till bachata på torsdagar istället?")]);
      const real = await db.query("SELECT mapp FROM mejl WHERE message_id = 'q2@x'");
      assert.deepEqual(real.map((r) => r.mapp), ["INBOX"]);
      assert.equal((await similarAnswered(db, ftsQuery("bachata torsdagar")))[0].fraga, "Kan jag byta till bachata på torsdagar istället?");

      assert.deepEqual((await threadMails(db, ["q1@x", "a1@x"])).map((t) => t.riktning), ["in", "ut"]);

      await setState(db, "nyckel", "ett");
      await setState(db, "nyckel", "två med å");
      assert.equal(await getState(db, "nyckel"), "två med å");

      await saveDraft(db, { messageId: "q3@x", atgard: "utkast", kategori: "byte", modell: "m", text: "t", skal: "s" });
      await saveDraft(db, { messageId: "q3@x", atgard: "utkast", kategori: "byte", modell: "m", text: "t2", skal: "s" });
      assert.equal(await hasDraft(db, "q3@x"), true);

      await saveUsage(db, "2025-03-01", { m: { in: 10, ut: 2, cacheLas: 1, cacheSkriv: 0, anrop: 1 } });
      await saveUsage(db, "2025-03-01", { m: { in: 5, ut: 1, cacheLas: 0, cacheSkriv: 3, anrop: 1 } });
      const [u] = await db.query("SELECT in_tok, ut_tok, cache_skriv, anrop FROM forbrukning WHERE dag = ?", ["2025-03-01"]);
      assert.deepEqual([u.in_tok, u.ut_tok, u.cache_skriv, u.anrop].map(Number), [15, 3, 3, 2]);

      await db.query(
        `INSERT OR IGNORE INTO larande (message_id, skickat_id, skapad, kategori, likhet, grad, typ, lardom, regelforslag, modell) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ["q1@x", "a1@x", "2025-03-02T00:00:00Z", "sjuk", 0.4, "ändrat", "fakta", "l", "", "m"],
      );
      await db.query(
        `INSERT OR IGNORE INTO larande (message_id, skickat_id, skapad, kategori, likhet, grad, typ, lardom, regelforslag, modell) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ["q1@x", "a1@x", "2025-03-02T00:00:00Z", "sjuk", 0.4, "ändrat", "fakta", "l", "", "m"],
      );
      const stats = await collect(db, { now: new Date("2025-03-05T00:00:00Z"), days: 7 });
      assert.equal(stats.utkast, 1);

      await db.query(`INSERT INTO provbank (korning, message_id, atgard, likhet, grad, bedomning, bedomning_skal) VALUES (?, ?, ?, ?, ?, ?, ?)`, ["k", "q1@x", "utkast", 0.5, "ändrat", "delvis", "skäl"]);
      assert.equal((await sample(db, { antal: 10 })).length, 2);

      // Many unanswered mails about the same thing must not crowd out the answered one.
      await saveMail(db, Array.from({ length: 90 }, (_, i) => mail(`brus${i}@x`, "in", "2025-01-05T10:00:00Z", "pengarna tillbaka salsakursen pengarna tillbaka salsakursen")));
      assert.equal((await similarAnswered(db, ftsQuery("pengarna tillbaka salsakursen")))[0]?.message_id ?? "q1", "q1");
      assert.match((await similarAnswered(db, ftsQuery("pengarna tillbaka salsakursen")))[0].svar, /läkarintyg/);
      assert.equal(await removeMails(db, Array.from({ length: 90 }, (_, i) => `brus${i}@x`)), 90);
      // A failure is not a finished mail, and gives way to the draft.
      await saveDraft(db, { messageId: "fel@x", atgard: "fel", kategori: "", modell: "m", text: "", skal: "x" });
      assert.equal(await hasDraft(db, "fel@x"), false);
      await saveDraft(db, { messageId: "fel@x", atgard: "utkast", kategori: "", modell: "m", text: "", skal: "" });
      assert.equal(await hasDraft(db, "fel@x"), true);
      const replied = (messageId, svaraTill = "kund@example.com") => hasReply(db, { messageId, fran: svaraTill, svaraTill });
      await saveMail(db, [
        mail("r1@x", "ut", "2025-03-01T10:00:00Z", "Hej", { svarPa: "rq@x", till: "a@example.com, Kund@example.com" }),
        mail("r2@x", "ut", "2025-03-01T10:00:00Z", "Kan du ta den?", { svarPa: "rq2@x", till: "kollega@example.com" }),
        mail("r3@x", "ut", "2025-03-01T10:00:00Z", "Se nedan", { svarPa: "rq3@x", till: "kund@example.com", amne: "VB: Byte" }),
      ]);
      assert.deepEqual(await Promise.all(["rq@x", "rq2@x", "rq3@x", "q3@x"].map((id) => replied(id))), [true, false, false, false]);
      await removeMails(db, ["r1@x", "r2@x", "r3@x"]);
      // One person is erased with the answers, and nobody else.
      await saveMail(db, [
        mail("p1@x", "in", "2025-03-01T10:00:00Z", "Hej från Pia", { fran: "pia_x@example.com" }),
        mail("p2@x", "ut", "2025-03-01T11:00:00Z", "Hej Pia", { svarPa: "p1@x", fran: "info@example.com", till: "annan@example.com" }),
        mail("p3@x", "in", "2025-03-01T10:00:00Z", "Hej från Per", { fran: "piaax@example.com" }),
      ]);
      await setState(db, "kansligt:h@x", "1");
      assert.deepEqual([...(await sensitiveIds(db))], ["h@x"]);
      assert.equal(await erasePerson(db, "Pia_x@example.com"), 2);
      assert.deepEqual((await db.query("SELECT message_id FROM mejl WHERE message_id LIKE 'p%'")).map((r) => r.message_id), ["p3@x"]);
      await removeMails(db, ["p3@x"]);
      // Through the contact form: the visitor is in Reply-To, or for older mail only in the text.
      const form = { fran: "info@example.com" };
      await saveMail(db, [
        mail("f1@x", "in", "2025-03-01T10:00:00Z", "Formulär", { ...form, svaraTill: "pia@example.com" }),
        mail("f2@x", "in", "2025-03-01T10:00:00Z", "Gammalt formulär", form),
        mail("f2s@x", "ut", "2025-03-01T11:00:00Z", "Hej Pia", { ...form, svarPa: "f2@x", till: "pia@example.com" }),
        mail("f3@x", "in", "2025-03-01T10:00:00Z", "E-post: Pia@example.com\nHej", form),
        mail("f4@x", "in", "2025-03-01T10:00:00Z", "E-post: anna-pia@example.com\nHej", form),
        mail("f5@x", "in", "2025-03-01T10:00:00Z", "Jag har skrivit till pia@example.com", { fran: "per@example.com" }),
        // Another customer's mail that we also answered to her, and a form mail that names her.
        mail("f6@x", "in", "2025-03-01T10:00:00Z", "Hej från Bo", { fran: "bo@example.com" }),
        mail("f6b@x", "ut", "2025-03-01T11:00:00Z", "Hej Bo", { ...form, svarPa: "f6@x", till: "bo@example.com" }),
        mail("f6p@x", "ut", "2025-03-01T11:00:00Z", "Hej Pia", { ...form, svarPa: "f6@x", till: "pia@example.com" }),
        mail("f7@x", "in", "2025-03-01T10:00:00Z", "Kan pia@example.com ta min plats?", { ...form, svaraTill: "bo@example.com" }),
      ]);
      assert.equal(await erasePerson(db, "pia@example.com", { egna: ["info@example.com"] }), 5);
      assert.deepEqual((await db.query("SELECT message_id FROM mejl WHERE message_id LIKE 'f%' ORDER BY message_id")).map((r) => r.message_id), ["f4@x", "f5@x", "f6@x", "f6b@x", "f7@x"]);
      await removeMails(db, ["f4@x", "f5@x", "f6@x", "f6b@x", "f7@x"]);
      const lang = "alexandra.bergstrom-lindqvist@kommunikationsbyran.example.com";
      await saveMail(db, [mail("l1@x", "ut", "2025-03-01T10:00:00Z", "Hej", { till: lang })]);
      assert.equal(await erasePerson(db, lang), 1);
      await db.query("DELETE FROM utkast WHERE message_id = 'fel@x'");

      const n = await indexArchive(db, async (texts) => texts.map((_, i) => Array.from({ length: 8 }, (__, j) => (i + j) % 3)));
      assert.equal(n, 3);
      assert.equal((await loadVectors(db)).length, 3);

      // Opening again finds everything in place.
      await db.close();
      db = await open(env);
      assert.equal(await getState(db, "nyckel"), "två med å");

      assert.equal(await prune(db, "2025-02-15"), 4);
      const left = await db.query("SELECT message_id FROM mejl ORDER BY message_id");
      assert.deepEqual(left.map((r) => r.message_id), ["q3@x"]);
      assert.equal((await similarAnswered(db, ftsQuery("pengarna tillbaka"))).length, 0);
      assert.equal((await loadVectors(db)).length, 1);
      assert.equal(CITAT, "(citat)");
    } finally {
      await db.close();
    }
  });
}

test("valet av databas", () => {
  assert.equal(databaseKind({}), "fil");
  assert.equal(databaseKind({ MEJL_D1_DATABASE_ID: "x" }), "d1");
  assert.equal(databaseKind({ MEJL_DATABAS: "MariaDB" }), "mysql");
  assert.equal(databaseKind({ MEJL_DATABAS: "postgresql", MEJL_D1_DATABASE_ID: "x" }), "postgres");
  assert.equal(databaseKind({ MEJL_DATABAS: "mssql" }), "sqlserver");
  assert.throws(() => databaseKind({ MEJL_DATABAS: "oracle" }), /d1, fil, mysql, postgres eller sqlserver/);
});

test("frågorna översätts till MySQL, Postgres och SQL Server", () => {
  const ignore = "INSERT OR IGNORE INTO utkast (a, b) VALUES (?, ?)";
  assert.equal(translate(ignore, "mysql"), "INSERT IGNORE INTO utkast (a, b) VALUES (?, ?)");
  assert.equal(translate(ignore, "postgres"), "INSERT INTO utkast (a, b) VALUES ($1, $2) ON CONFLICT DO NOTHING");
  const upsert = "INSERT INTO lage (nyckel, varde) VALUES (?, ?) ON CONFLICT (nyckel) DO UPDATE SET varde = excluded.varde";
  assert.equal(translate(upsert, "mysql"), "INSERT INTO lage (nyckel, varde) VALUES (?, ?) ON DUPLICATE KEY UPDATE varde = VALUES(varde)");
  assert.equal(translate(upsert, "postgres"), "INSERT INTO lage (nyckel, varde) VALUES ($1, $2) ON CONFLICT (nyckel) DO UPDATE SET varde = excluded.varde");
  assert.equal(translate(upsert, "sqlite"), upsert);
  assert.match(translate(upsert, "mssql"), /^MERGE INTO lage WITH \(HOLDLOCK\)\s+USING \(SELECT @p1 AS nyckel, @p2 AS varde\) AS excluded\s+ON lage\.nyckel = excluded\.nyckel\s+WHEN MATCHED THEN UPDATE SET varde = excluded\.varde\s+WHEN NOT MATCHED THEN INSERT \(nyckel, varde\) VALUES \(excluded\.nyckel, excluded\.varde\);$/);
  assert.match(translate(ignore, "mssql"), /ON utkast\.message_id = excluded\.message_id/);
  assert.doesNotMatch(translate(ignore, "mssql"), /WHEN MATCHED/);
  assert.equal(translate("SELECT id FROM mejl WHERE length(text) > ? ORDER BY id LIMIT ?", "mssql"), "SELECT id FROM mejl WHERE LEN(text) > @p1 ORDER BY id OFFSET 0 ROWS FETCH NEXT @p2 ROWS ONLY");
  assert.equal(translate("ALTER TABLE x ADD COLUMN y TEXT", "mssql"), "ALTER TABLE x ADD y TEXT");
});

test("lösenordet i databasadressen syns aldrig i ett fel", async () => {
  const env = { MEJL_DATABAS: "postgres", MEJL_DATABAS_URL: "postgres://u:hemligt@127.0.0.1:1/x" };
  await assert.rejects(open(env), (e) => !e.message.includes("hemligt"));
  await assert.rejects(open({ MEJL_DATABAS: "mysql" }), /MEJL_DATABAS_URL saknas/);
  await assert.rejects(open({ MEJL_DATABAS: "mysql", MEJL_DATABAS_URL: "postgres://x@y/z" }), /ska börja med mysql:\/\//);
});

test("D1: tillfälliga fel provas igen, men aldrig det som skulle räknas två gånger", async () => {
  const env = { MEJL_D1_DATABASE_ID: "x", CLOUDFLARE_ACCOUNT_ID: "a", CLOUDFLARE_API_TOKEN: "t", MEJL_VANTA_MS: "1" };
  const good = { ok: true, status: 200, json: async () => ({ success: true, result: [{ results: [] }] }) };
  const down = { ok: false, status: 503, json: async () => ({ success: false, errors: [{ message: "nere" }] }) };
  let answers = [];
  let calls = 0;
  const db = await open(env, { fetchImpl: async () => { calls++; const a = answers.shift() ?? good; if (a instanceof Error) throw a; return a; } });
  const count = async (list, fn) => { answers = list; calls = 0; await fn(); return calls; };
  assert.equal(await count([down, new Error("bruten")], () => db.query("SELECT 1")), 3);
  assert.equal(await count([down], () => assert.rejects(saveUsage(db, "d", { m: { in: 1, ut: 1, anrop: 1 } }), /nere/)), 1);
  const cut = { ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected end: "anna@example.com"'); } };
  assert.equal(await count([cut], () => db.query("SELECT 1")), 2);
  assert.equal(await count([cut, cut, cut, cut], () => assert.rejects(db.query("SELECT 1"), (e) => /inte fram helt/.test(e.message) && !e.message.includes("anna"))), 4);
  assert.equal(await count([down, down, down, down], () => assert.rejects(db.query("SELECT 1"), /nere/)), 4);
});
