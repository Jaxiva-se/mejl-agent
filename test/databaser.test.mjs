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
import { CITAT, databaseKind, getState, hasDraft, maxUid, open, prune, saveDraft, saveMail, saveUsage, setState, similarAnswered, threadMails, translate } from "../lib/db.js";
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
