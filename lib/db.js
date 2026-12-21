/*
  Databasen för mejlagenten: arkivet av alla mejl, utkasten och läget (var vi är i inkorgen).

  Fem val, samma kod (MEJL_DATABAS):
  - d1        Cloudflare D1 över REST (MEJL_D1_DATABASE_ID, CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN).
  - fil       En SQLite-fil på disken (MEJL_DB, standard .mejl.sqlite). För egen server, test och utveckling.
  - mysql     MySQL eller MariaDB (MEJL_DATABAS_URL, mysql://användare:lösenord@värd:3306/databas).
  - postgres  PostgreSQL (MEJL_DATABAS_URL, postgres://användare:lösenord@värd:5432/databas).
  - sqlserver Microsoft SQL Server eller Azure SQL (MEJL_DATABAS_URL, sqlserver://användare:lösenord@värd:1433/databas).
  Utan MEJL_DATABAS: d1 om MEJL_D1_DATABASE_ID är satt, annars fil.

  MySQL, Postgres och SQL Server kräver krypterad anslutning (TLS), utom mot den egna datorn. MEJL_DATABAS_TLS=av
  stänger av det, till exempel i ett eget nät.

  Frågorna skrivs i SQLite-form; translate() gör om de få skillnaderna, och sökningen i arkivet
  har en egen variant per databas (searchDialect).

  Mejlen innehåller personuppgifter. De ligger bara här, aldrig i repot och aldrig i loggar.
*/

// Column types per database. KEY is text that is unique, a key or compared often: MySQL needs a length.
const TYPES = {
  sqlite: { ID: "INTEGER PRIMARY KEY", INT: "INTEGER", KEY: "TEXT", TEXT: "TEXT", TEXTDEF: "TEXT NOT NULL DEFAULT ''", REAL: "REAL" },
  postgres: { ID: "BIGSERIAL PRIMARY KEY", INT: "BIGINT", KEY: "TEXT", TEXT: "TEXT", TEXTDEF: "TEXT NOT NULL DEFAULT ''", REAL: "DOUBLE PRECISION" },
  mysql: { ID: "BIGINT AUTO_INCREMENT PRIMARY KEY", INT: "BIGINT", KEY: "VARCHAR(255)", TEXT: "MEDIUMTEXT", TEXTDEF: "MEDIUMTEXT NOT NULL DEFAULT ('')", REAL: "DOUBLE" },
  // An index key may be at most 900 bytes (1 700 for a non-clustered one): 400 characters.
  mssql: { ID: "BIGINT IDENTITY(1,1) PRIMARY KEY", INT: "BIGINT", KEY: "NVARCHAR(400)", TEXT: "NVARCHAR(MAX)", TEXTDEF: "NVARCHAR(MAX) NOT NULL DEFAULT ''", REAL: "FLOAT" },
};

const TABLES = (t) => [
  `CREATE TABLE IF NOT EXISTS mejl (
     id ${t.ID},
     message_id ${t.KEY} NOT NULL UNIQUE,
     svar_pa ${t.KEY} NOT NULL DEFAULT '',
     riktning ${t.KEY} NOT NULL,
     mapp ${t.KEY} NOT NULL,
     uid ${t.INT} NOT NULL,
     fran ${t.TEXTDEF},
     till ${t.TEXTDEF},
     amne ${t.TEXTDEF},
     datum ${t.KEY} NOT NULL DEFAULT '',
     text ${t.TEXTDEF}
   )`,
  `CREATE INDEX IF NOT EXISTS mejl_svar_pa ON mejl (svar_pa)`,
  `CREATE TABLE IF NOT EXISTS utkast (
     id ${t.ID},
     message_id ${t.KEY} NOT NULL UNIQUE,
     skapad ${t.KEY} NOT NULL,
     atgard ${t.KEY} NOT NULL,
     kategori ${t.TEXTDEF},
     modell ${t.KEY} NOT NULL DEFAULT '',
     text ${t.TEXTDEF},
     skal ${t.TEXTDEF},
     kallor ${t.TEXTDEF}
   )`,
  `CREATE TABLE IF NOT EXISTS lage (nyckel ${t.KEY} PRIMARY KEY, varde ${t.TEXT} NOT NULL)`,
  // Tokens per day and model, for the cost in the weekly report.
  `CREATE TABLE IF NOT EXISTS forbrukning (
     dag ${t.KEY} NOT NULL,
     modell ${t.KEY} NOT NULL,
     in_tok ${t.INT} NOT NULL DEFAULT 0,
     ut_tok ${t.INT} NOT NULL DEFAULT 0,
     cache_las ${t.INT} NOT NULL DEFAULT 0,
     cache_skriv ${t.INT} NOT NULL DEFAULT 0,
     anrop ${t.INT} NOT NULL DEFAULT 0,
     PRIMARY KEY (dag, modell)
   )`,
  // One row per answered mail that had a draft: how alike draft and sent answer were, and the lesson.
  `CREATE TABLE IF NOT EXISTS larande (
     id ${t.ID},
     message_id ${t.KEY} NOT NULL UNIQUE,
     skickat_id ${t.KEY} NOT NULL,
     skapad ${t.KEY} NOT NULL,
     kategori ${t.TEXTDEF},
     likhet ${t.REAL} NOT NULL,
     grad ${t.KEY} NOT NULL,
     typ ${t.KEY} NOT NULL DEFAULT '',
     lardom ${t.TEXTDEF},
     regelforslag ${t.TEXTDEF},
     modell ${t.KEY} NOT NULL DEFAULT ''
   )`,
  // Meaning search: one vector per customer question, int8 in base64 (lib/vektor.js).
  `CREATE TABLE IF NOT EXISTS vektor (id ${t.INT} PRIMARY KEY, v ${t.TEXT} NOT NULL)`,
  // The eval bench: old questions answered again by the agent, compared with what was sent.
  `CREATE TABLE IF NOT EXISTS provbank (
     id ${t.ID},
     korning ${t.KEY} NOT NULL,
     message_id ${t.KEY} NOT NULL,
     kategori ${t.TEXTDEF},
     atgard ${t.KEY} NOT NULL,
     likhet ${t.REAL} NOT NULL,
     grad ${t.KEY} NOT NULL,
     utkast ${t.TEXTDEF},
     modell ${t.KEY} NOT NULL DEFAULT ''
   )`,
];

// Columns added after a table was first made. A column that is already there is fine.
const MIGRATIONS = (t) => [
  `ALTER TABLE provbank ADD COLUMN bedomning ${t.KEY} NOT NULL DEFAULT ''`,
  `ALTER TABLE provbank ADD COLUMN bedomning_skal ${t.TEXTDEF}`,
  // The questions in a draft (JSON list), whose answers are read once the office has replied.
  `ALTER TABLE utkast ADD COLUMN fragor ${t.TEXTDEF}`,
  // The visitor behind a contact form (Reply-To), when it is not the sender: needed to erase a person.
  `ALTER TABLE mejl ADD COLUMN svara_till ${t.KEY} NOT NULL DEFAULT ''`,
];

/*
  The search in the archive. SQLite has a separate full-text table (FTS5) kept in step with mejl;
  MySQL and Postgres search the mejl table itself through an index, so their extra statements are none.
  Every `rank` is lower-is-better, like FTS5's.
*/
// Only questions we have answered are worth a place among the hits, so the filter sits inside the
// search, before its LIMIT. Two parameters, after the words: the mail itself and the cutoff date.
const ANSWERED = `f.riktning = 'in' AND f.message_id <> ?
        AND EXISTS (SELECT 1 FROM mejl s WHERE s.svar_pa = f.message_id AND s.riktning = 'ut' AND s.datum < ?)`;

const searchDialect = {
  sqlite: {
    schema: [`CREATE VIRTUAL TABLE IF NOT EXISTS mejl_fts USING fts5(amne, text, tokenize = 'unicode61 remove_diacritics 0')`],
    // The search row is looked up by rowid, so storing a mail costs the same however big the archive is.
    add: (messageId) => [
      {
        sql: `INSERT INTO mejl_fts (rowid, amne, text)
              SELECT m.id, m.amne, m.text FROM mejl m
               WHERE m.message_id = ? AND NOT EXISTS (SELECT 1 FROM mejl_fts WHERE rowid = m.id)`,
        params: [messageId],
      },
    ],
    remove: (where, params) => [{ sql: `DELETE FROM mejl_fts WHERE rowid IN (SELECT id FROM mejl WHERE ${where})`, params }],
    removeIds: (marks, ids) => [{ sql: `DELETE FROM mejl_fts WHERE rowid IN (${marks})`, params: ids }],
    hits: `SELECT f.id AS rid, mejl_fts.rank AS r FROM mejl_fts JOIN mejl f ON f.id = mejl_fts.rowid
            WHERE mejl_fts MATCH ? AND ${ANSWERED} ORDER BY mejl_fts.rank LIMIT 60`,
    hitParams: (words) => [words.map((w) => `"${w}"`).join(" OR ")],
  },
  mysql: {
    // utf8mb4_swedish_ci keeps å, ä and ö apart from a and o.
    schema: [`ALTER TABLE mejl ADD FULLTEXT INDEX mejl_sok (amne, text)`],
    add: () => [],
    remove: () => [],
    removeIds: () => [],
    hits: `SELECT f.id AS rid, -MATCH(f.amne, f.text) AGAINST (? IN NATURAL LANGUAGE MODE) AS r FROM mejl f
            WHERE MATCH(f.amne, f.text) AGAINST (? IN NATURAL LANGUAGE MODE) AND ${ANSWERED} ORDER BY r LIMIT 60`,
    hitParams: (words) => [words.join(" "), words.join(" ")],
  },
  postgres: {
    // 'simple' lowercases and keeps every word as written, like the SQLite search.
    schema: [`CREATE INDEX IF NOT EXISTS mejl_sok ON mejl USING GIN (to_tsvector('simple', amne || ' ' || text))`],
    add: () => [],
    remove: () => [],
    removeIds: () => [],
    hits: `SELECT f.id AS rid, -ts_rank(to_tsvector('simple', f.amne || ' ' || f.text), q) AS r
             FROM mejl f, to_tsquery('simple', ?) q
            WHERE to_tsvector('simple', f.amne || ' ' || f.text) @@ q AND ${ANSWERED} ORDER BY r LIMIT 60`,
    hitParams: (words) => [words.join(" | ")],
  },
  mssql: {
    // Full-text search is an extra feature in SQL Server that many servers lack (Azure SQL Edge,
    // some hosts), so the archive is searched with LIKE and ranked by how many words match.
    schema: [],
    add: () => [],
    remove: () => [],
    removeIds: () => [],
    hits: (words) => {
      const w = words.slice(0, 20);
      return `SELECT f.id AS rid, -(${w.map(() => "CASE WHEN f.amne LIKE ? OR f.text LIKE ? THEN 1 ELSE 0 END").join(" + ")}) AS r FROM mejl f
            WHERE (${w.map(() => "f.amne LIKE ? OR f.text LIKE ?").join(" OR ")}) AND ${ANSWERED} ORDER BY r LIMIT 60`;
    },
    hitParams: (words) => {
      const like = words.slice(0, 20).flatMap((w) => [`%${w}%`, `%${w}%`]);
      return [...like, ...like];
    },
  },
};

/** The unique key for each table that gets INSERT OR IGNORE, which SQL Server writes as a MERGE. */
const UNIQUE = { mejl: ["message_id"], utkast: ["message_id"], larande: ["message_id"] };

/** INSERT ... VALUES (...) with OR IGNORE or ON CONFLICT ... DO UPDATE, as a T-SQL MERGE. */
function merge(sql) {
  const m = sql.match(/^\s*INSERT (OR IGNORE )?INTO (\w+) \(([^)]*)\)\s*VALUES \(([^)]*)\)\s*(?:ON CONFLICT \(([^)]*)\) DO UPDATE SET ([\s\S]*))?$/);
  if (!m) return null;
  const [, ignore, table, colText, valText, keyText, set] = m;
  if (!ignore && !keyText) return null;
  const cols = colText.split(",").map((c) => c.trim());
  const vals = valText.split(",").map((v) => v.trim());
  const keys = keyText ? keyText.split(",").map((k) => k.trim()) : UNIQUE[table];
  if (!keys) throw new Error(`Ingen unik nyckel för ${table}`);
  return `MERGE INTO ${table} WITH (HOLDLOCK)
    USING (SELECT ${vals.map((v, i) => `${v} AS ${cols[i]}`).join(", ")}) AS excluded
       ON ${keys.map((k) => `${table}.${k} = excluded.${k}`).join(" AND ")}
    ${set ? `WHEN MATCHED THEN UPDATE SET ${set.trim()}` : ""}
    WHEN NOT MATCHED THEN INSERT (${cols.join(", ")}) VALUES (${cols.map((c) => `excluded.${c}`).join(", ")});`;
}

/**
  The few places where the SQL differs: duplicates ignored, upserts and placeholders.
  Queries are written for SQLite and translated here.
*/
export function translate(sql, dialect) {
  if (dialect === "mysql") {
    return sql
      .replace(/INSERT OR IGNORE INTO/g, "INSERT IGNORE INTO")
      .replace(/ON CONFLICT \([^)]*\) DO UPDATE SET/g, "ON DUPLICATE KEY UPDATE")
      .replace(/excluded\.(\w+)/g, "VALUES($1)");
  }
  if (dialect === "postgres") {
    let out = sql;
    if (/INSERT OR IGNORE INTO/.test(out)) out = `${out.replace(/INSERT OR IGNORE INTO/g, "INSERT INTO")} ON CONFLICT DO NOTHING`;
    let n = 0;
    return out.replace(/\?/g, () => `$${++n}`);
  }
  if (dialect === "mssql") {
    const out = (merge(sql) ?? sql)
      .replace(/CREATE (TABLE|INDEX) IF NOT EXISTS/g, "CREATE $1")
      .replace(/ADD COLUMN/g, "ADD")
      .replace(/PRIMARY KEY \(/g, "PRIMARY KEY NONCLUSTERED (")
      .replace(/\blength\(/g, "LEN(")
      // Every LIMIT follows an ORDER BY, which is what OFFSET ... FETCH needs.
      .replace(/LIMIT (\?|\d+)/g, "OFFSET 0 ROWS FETCH NEXT $1 ROWS ONLY");
    let n = 0;
    return out.replace(/\?/g, () => `@p${++n}`);
  }
  return sql;
}

/** D1 takes parameters as strings; SQLite's column affinity turns them back into numbers. */
const asParams = (params = []) => params.map((p) => (p === null || p === undefined ? "" : String(p)));
/** MySQL and Postgres take the values as they are; only a missing value becomes empty text. */
const asValues = (params = []) => params.map((p) => (p === null || p === undefined ? "" : p));

// Counters and plain inserts would count twice if a request that did go through were sent again.
const once = (sql) => /^\s*INSERT INTO (forbrukning|provbank)\b/i.test(sql);

function d1({ accountId, databaseId, token, fetchImpl = fetch, waitMs = 1000, retries = 3 }) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/query`;
  async function call(body) {
    const repeatable = !(body.batch ?? [body]).some((s) => once(s.sql));
    const pause = (attempt) => new Promise((ok) => setTimeout(ok, waitMs * 2 ** attempt));
    for (let attempt = 0; ; attempt++) {
      let res;
      let data;
      try {
        res = await fetchImpl(url, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(60_000),
        });
        data = await res.json().catch(() => null);
        // Cut off on the way. The parser's own message may quote the rows, so it is not passed on.
        if (!data && res.ok) throw new Error("svaret kom inte fram helt");
        data ??= {};
      } catch (e) {
        if (!repeatable || attempt >= retries) throw new Error(`D1: ingen kontakt (${e.name === "TimeoutError" ? "inget svar i tid" : e.message})`);
        await pause(attempt);
        continue;
      }
      if (res.ok && data.success) return data.result ?? [];
      // 429 was never carried out; a server fault may have been.
      if ((res.status === 429 || (res.status >= 500 && repeatable)) && attempt < retries) {
        await pause(attempt);
        continue;
      }
      // Cloudflare's own message only: it never contains the rows we sent.
      const why = (data.errors ?? []).map((e) => e.message).join("; ") || `HTTP ${res.status}`;
      throw new Error(`D1: ${why}`);
    }
  }
  return {
    namn: "d1",
    dialekt: "sqlite",
    async query(sql, params) {
      const [first] = await call({ sql, params: asParams(params) });
      return first?.results ?? [];
    },
    async batch(statements) {
      if (!statements.length) return;
      await call({ batch: statements.map((s) => ({ sql: s.sql, params: asParams(s.params) })) });
    },
    async close() {},
  };
}

async function file(path) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path);
  const run = (sql, params) => {
    const stmt = db.prepare(sql);
    return /^\s*(select|with)/i.test(sql) ? stmt.all(...asParams(params)) : (stmt.run(...asParams(params)), []);
  };
  return {
    namn: "fil",
    dialekt: "sqlite",
    async query(sql, params) {
      return run(sql, params);
    },
    async batch(statements) {
      db.exec("BEGIN");
      try {
        for (const s of statements) run(s.sql, s.params);
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    async close() {
      db.close();
    },
  };
}

const LOCAL = /^(localhost|127\.0\.0\.1|::1|\[::1\])$/;

/** TLS unless the server is this computer or MEJL_DATABAS_TLS=av. The certificate is checked. */
function tls(url, env) {
  if (env.MEJL_DATABAS_TLS === "av" || LOCAL.test(url.hostname) || url.searchParams.has("socket")) return undefined;
  return { rejectUnauthorized: true };
}

function parseUrl(env, schemes) {
  if (!env.MEJL_DATABAS_URL) throw new Error("MEJL_DATABAS_URL saknas");
  let url;
  try {
    url = new URL(env.MEJL_DATABAS_URL);
  } catch {
    throw new Error("MEJL_DATABAS_URL är ingen giltig adress");
  }
  if (!schemes.includes(url.protocol.replace(":", ""))) throw new Error(`MEJL_DATABAS_URL ska börja med ${schemes[0]}://`);
  return url;
}

// The driver's own message, without the address, which can hold the password.
const clean = (e, env) => new Error(String(e.message).replaceAll(env.MEJL_DATABAS_URL ?? "\u0000", "[adressen]"));

async function mysql(env) {
  const url = parseUrl(env, ["mysql", "mariadb"]);
  const { createConnection } = await import("mysql2/promise");
  const conn = await createConnection({
    host: url.hostname,
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: url.pathname.slice(1),
    socketPath: url.searchParams.get("socket") || undefined,
    ssl: tls(url, env),
    charset: "utf8mb4_swedish_ci",
    supportBigNumbers: true,
    decimalNumbers: true,
  }).catch((e) => {
    throw clean(e, env);
  });
  const run = async (sql, params) => {
    const [rows] = await conn.query(translate(sql, "mysql"), asValues(params));
    return Array.isArray(rows) ? rows : [];
  };
  return {
    namn: "mysql",
    dialekt: "mysql",
    query: run,
    async batch(statements) {
      if (!statements.length) return;
      await conn.beginTransaction();
      try {
        for (const s of statements) await run(s.sql, s.params);
        await conn.commit();
      } catch (e) {
        await conn.rollback().catch(() => {});
        throw e;
      }
    },
    async close() {
      await conn.end().catch(() => {});
    },
  };
}

async function sqlserver(env) {
  const url = parseUrl(env, ["sqlserver", "mssql"]);
  const sql = (await import("mssql")).default;
  const local = LOCAL.test(url.hostname) || env.MEJL_DATABAS_TLS === "av";
  const pool = new sql.ConnectionPool({
    server: url.hostname,
    port: Number(url.port || 1433),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: url.pathname.slice(1),
    pool: { max: 1 },
    // Always encrypted; the certificate is checked except on this computer or with TLS off.
    options: { encrypt: true, trustServerCertificate: local },
  });
  await pool.connect().catch((e) => {
    throw clean(e, env);
  });
  // Counts and ids come back as numbers, as from SQLite (the driver gives BIGINT as text).
  const numbers = (rows, columns) => {
    const big = Object.values(columns ?? {}).filter((c) => c.type === sql.BigInt).map((c) => c.name);
    if (big.length) for (const row of rows) for (const k of big) if (typeof row[k] === "string") row[k] = Number(row[k]);
    return rows;
  };
  const type = (v) => (typeof v === "number" ? (Number.isInteger(v) ? sql.BigInt : sql.Float) : sql.NVarChar(sql.MAX));
  let tx = null;
  const run = async (text, params) => {
    const req = (tx ?? pool).request();
    asValues(params).forEach((v, i) => req.input(`p${i + 1}`, type(v), v));
    const res = await req.query(translate(text, "mssql"));
    return numbers(res.recordset ?? [], res.recordset?.columns);
  };
  return {
    namn: "sqlserver",
    dialekt: "mssql",
    query: run,
    async batch(statements) {
      if (!statements.length) return;
      tx = new sql.Transaction(pool);
      await tx.begin();
      try {
        for (const s of statements) await run(s.sql, s.params);
        await tx.commit();
      } catch (e) {
        await tx.rollback().catch(() => {});
        throw e;
      } finally {
        tx = null;
      }
    },
    async close() {
      await pool.close().catch(() => {});
    },
  };
}

async function postgres(env) {
  const url = parseUrl(env, ["postgres", "postgresql"]);
  const pg = (await import("pg")).default;
  // Counts and ids come back as numbers, as from SQLite.
  pg.types.setTypeParser(20, (v) => Number(v));
  const client = new pg.Client({
    host: url.searchParams.get("host") || url.hostname,
    port: Number(url.port || 5432),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: url.pathname.slice(1),
    ssl: tls(url, env),
  });
  await client.connect().catch((e) => {
    throw clean(e, env);
  });
  const run = async (sql, params) => (await client.query(translate(sql, "postgres"), asValues(params))).rows ?? [];
  return {
    namn: "postgres",
    dialekt: "postgres",
    query: run,
    async batch(statements) {
      if (!statements.length) return;
      await client.query("BEGIN");
      try {
        for (const s of statements) await run(s.sql, s.params);
        await client.query("COMMIT");
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        throw e;
      }
    },
    async close() {
      await client.end().catch(() => {});
    },
  };
}

/** Which database the environment points at. */
export function databaseKind(env = process.env) {
  const v = (env.MEJL_DATABAS || "").trim().toLowerCase();
  if (v) {
    const kind = { d1: "d1", fil: "fil", sqlite: "fil", mysql: "mysql", mariadb: "mysql", postgres: "postgres", postgresql: "postgres", sqlserver: "sqlserver", mssql: "sqlserver", azuresql: "sqlserver" }[v];
    if (!kind) throw new Error(`MEJL_DATABAS kan vara d1, fil, mysql, postgres eller sqlserver, inte ${v}`);
    return kind;
  }
  return env.MEJL_D1_DATABASE_ID ? "d1" : "fil";
}

// An object or index that already exists is fine: MySQL and SQL Server lack IF NOT EXISTS for some.
const ALREADY = /duplicate column|already exists|duplicate key name|duplicate entry|already an object named|specified more than once/i;

/** Opens the database the environment points at and makes sure the tables exist. */
export async function open(env = process.env, { fetchImpl } = {}) {
  const kind = databaseKind(env);
  let db;
  if (kind === "d1") {
    for (const k of ["MEJL_D1_DATABASE_ID", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"]) if (!env[k]) throw new Error(`${k} saknas`);
    db = d1({ accountId: env.CLOUDFLARE_ACCOUNT_ID, databaseId: env.MEJL_D1_DATABASE_ID, token: env.CLOUDFLARE_API_TOKEN, fetchImpl, waitMs: Number(env.MEJL_VANTA_MS ?? 1000) });
  } else if (kind === "mysql") {
    db = await mysql(env);
  } else if (kind === "postgres") {
    db = await postgres(env);
  } else if (kind === "sqlserver") {
    db = await sqlserver(env);
  } else {
    db = await file(env.MEJL_DB || ".mejl.sqlite");
  }
  db.sok = searchDialect[db.dialekt];
  const t = TYPES[db.dialekt];
  try {
    for (const sql of [...TABLES(t), ...db.sok.schema, ...MIGRATIONS(t)]) {
      await db.query(sql).catch((e) => {
        if (!ALREADY.test(e.message)) throw e;
      });
    }
  } catch (e) {
    await db.close();
    throw e;
  }
  return db;
}

/** The folder name of questions taken from the quote in our answer, when the original is gone. */
export const CITAT = "(citat)";

const insertMail = (db, m) => [
  {
    sql: `INSERT OR IGNORE INTO mejl (message_id, svar_pa, riktning, mapp, uid, fran, till, amne, datum, text, svara_till)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    params: [m.messageId, m.svarPa, m.riktning, m.mapp, m.uid, m.fran, m.till, m.amne, m.datum, m.text, m.svaraTill && m.svaraTill !== m.fran ? m.svaraTill : ""],
  },
  ...sok(db).add(m.messageId),
];

/** The search statements for this database. SQLite when the caller has no database at hand. */
const sok = (db) => db?.sok ?? searchDialect.sqlite;

const subject = (s) => String(s ?? "").replace(/^\s*((re|sv|vb|fw|fwd)\s*:\s*)+/i, "").trim();

const FORWARD = /^\s*(vb|fw|fwd)\s*:/i;

/**
  The statements that store one mail and make it searchable. Safe to run twice.

  - An incoming mail replaces a question that was only known from a quote.
  - An answer whose question is not in the archive stores the quoted question in its place
    (folder CITAT, the Message-ID the answer points at), so the pair still counts.
  - A mail we forwarded answers nobody, though some programs mark it as a reply.
*/
export function saveStatements(mail, db) {
  const m = mail.riktning === "ut" && FORWARD.test(mail.amne ?? "") ? { ...mail, svarPa: "" } : mail;
  const out = [];
  if (m.riktning === "in") {
    out.push(
      ...sok(db).remove("message_id = ? AND mapp = ?", [m.messageId, CITAT]),
      { sql: `DELETE FROM mejl WHERE message_id = ? AND mapp = ?`, params: [m.messageId, CITAT] },
    );
  }
  out.push(...insertMail(db, m));
  if (m.riktning === "ut" && m.svarPa && m.citat) {
    out.push(...insertMail(db, { messageId: m.svarPa, svarPa: "", riktning: "in", mapp: CITAT, uid: 0, fran: (m.till ?? "").split(",")[0].trim(), till: m.fran, amne: subject(m.amne), datum: "", text: m.citat }));
  }
  return out;
}

export async function saveMail(db, mails) {
  await db.batch(mails.flatMap((m) => saveStatements(m, db)));
}

export async function getState(db, key) {
  const [row] = await db.query(`SELECT varde FROM lage WHERE nyckel = ?`, [key]);
  return row?.varde ?? null;
}

export async function setState(db, key, value) {
  await db.query(`INSERT INTO lage (nyckel, varde) VALUES (?, ?) ON CONFLICT (nyckel) DO UPDATE SET varde = excluded.varde`, [key, value]);
}

/** The UIDs already archived from a folder. */
export async function archivedUids(db, mapp) {
  return new Set((await db.query(`SELECT uid FROM mejl WHERE mapp = ?`, [mapp])).map((r) => Number(r.uid)));
}

/** The highest UID already archived from a folder, or null. */
export async function maxUid(db, mapp) {
  const [row] = await db.query(`SELECT MAX(uid) AS n FROM mejl WHERE mapp = ?`, [mapp]);
  return row?.n === null || row?.n === undefined || row?.n === "" ? null : Number(row.n);
}

/**
  Whether the mail is done: a draft or a decision to skip it. A failed mail is not, nor one whose
  draft was saved but may never have reached the mailbox ("paborjat").
*/
export async function hasDraft(db, messageId) {
  const [row] = await db.query(`SELECT 1 AS finns FROM utkast WHERE message_id = ? AND atgard NOT IN ('fel', 'paborjat')`, [messageId]);
  return Boolean(row);
}

const addresses = (list) => String(list ?? "").toLowerCase().split(",").map((a) => a.trim()).filter(Boolean);

/** Whether the archive holds an answer from us to the customer's mail, sent to the customer. */
export async function hasReply(db, { messageId, fran, svaraTill }) {
  const rows = await db.query(`SELECT till FROM mejl WHERE svar_pa = ? AND riktning = 'ut'`, [messageId]);
  return rows.some((r) => addresses(r.till).some((a) => a === svaraTill || a === fran));
}

/** Whether an earlier run was stopped between saving a draft and marking it as placed. */
export async function unfinishedDraft(db, messageId) {
  const [row] = await db.query(`SELECT 1 AS finns FROM utkast WHERE message_id = ? AND atgard = 'paborjat'`, [messageId]);
  return Boolean(row);
}

/** The draft is in the mailbox. */
export async function draftPlaced(db, messageId) {
  await db.query(`UPDATE utkast SET atgard = 'utkast' WHERE message_id = ? AND atgard = 'paborjat'`, [messageId]);
}

/** Records what was done with a mail. It replaces an earlier failure or an unfinished draft, never a draft. */
export async function saveDraft(db, d) {
  await db.batch([{ sql: `DELETE FROM utkast WHERE message_id = ? AND atgard IN ('fel', 'paborjat')`, params: [d.messageId] }, {
    sql: `INSERT OR IGNORE INTO utkast (message_id, skapad, atgard, kategori, modell, text, skal, kallor, fragor) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    params: [d.messageId, new Date().toISOString(), d.atgard, d.kategori, d.modell, d.text, d.skal, JSON.stringify(d.kallor ?? []), d.fragor?.length ? JSON.stringify(d.fragor) : ""],
  }]);
}

/**
  Earlier questions that look like this one and that we answered, best match first.
  `match` is an FTS5 expression from text.js (ftsQuery); empty means nothing to search for.
*/
export async function similarAnswered(db, match, { limit = 5, notMessageId = "", fore = "9999" } = {}) {
  const words = String(match ?? "").match(/[\p{L}\p{N}]+/gu)?.filter((w) => w !== "OR") ?? [];
  if (!words.length) return [];
  // The ranking runs in the inner query: bm25 cannot be used once rows are joined and grouped.
  return db.query(
    `SELECT f.id AS id, f.amne AS amne, f.datum AS datum, f.text AS fraga,
            (SELECT s.text FROM mejl s WHERE s.svar_pa = f.message_id AND s.riktning = 'ut' ORDER BY s.datum LIMIT 1) AS svar
       FROM (${typeof sok(db).hits === "function" ? sok(db).hits(words) : sok(db).hits}) t
       JOIN mejl f ON f.id = t.rid
      ORDER BY t.r
      LIMIT ?`,
    [...sok(db).hitParams(words), notMessageId, fore, limit],
  );
}

/**
  The earlier mails in a thread, oldest first: the ids the new mail refers to (References and
  In-Reply-To), as they are in the archive. At most `limit` of the latest.
*/
export async function threadMails(db, ids, { limit = 6 } = {}) {
  const wanted = [...new Set(ids.filter(Boolean))].slice(-20);
  if (!wanted.length) return [];
  const rows = await db.query(
    `SELECT message_id, riktning, amne, datum, text FROM mejl WHERE message_id IN (${wanted.map(() => "?").join(", ")}) AND text <> '' ORDER BY datum`,
    wanted,
  );
  return rows.slice(-limit);
}

/** Adds this run's tokens to the day's row per model. */
export async function saveUsage(db, dag, usage) {
  const statements = Object.entries(usage).map(([modell, u]) => ({
    sql: `INSERT INTO forbrukning (dag, modell, in_tok, ut_tok, cache_las, cache_skriv, anrop) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (dag, modell) DO UPDATE SET in_tok = forbrukning.in_tok + excluded.in_tok, ut_tok = forbrukning.ut_tok + excluded.ut_tok,
            cache_las = forbrukning.cache_las + excluded.cache_las, cache_skriv = forbrukning.cache_skriv + excluded.cache_skriv, anrop = forbrukning.anrop + excluded.anrop`,
    params: [dag, modell, u.in, u.ut, u.cacheLas, u.cacheSkriv, u.anrop],
  }));
  await db.batch(statements);
}

/**
  Deletes mail older than `before` (ISO date) from the archive and the search, at most `limit`
  mails per call so a first clean-up does not use a day's database quota. Drafts and lessons
  of the same age go too. Questions taken from quotes go when no kept answer points at them.
  Returns how many mails were deleted.
*/
export async function prune(db, before, { limit = 2000 } = {}) {
  const old = await db.query(`SELECT id FROM mejl WHERE datum <> '' AND datum < ? ORDER BY datum LIMIT ?`, [before, limit]);
  if (old.length) {
    const ids = old.map((r) => r.id);
    for (let i = 0; i < ids.length; i += 90) {
      const part = ids.slice(i, i + 90);
      const marks = part.map(() => "?").join(", ");
      await db.batch([
        ...sok(db).removeIds(marks, part),
        { sql: `DELETE FROM mejl WHERE id IN (${marks})`, params: part },
      ]);
    }
  }
  await db.batch([
    // MySQL cannot read the table it deletes from, so the answers are read through a derived table.
    ...sok(db).remove("mapp = ? AND message_id NOT IN (SELECT svar_pa FROM (SELECT svar_pa FROM mejl WHERE svar_pa <> '') x)", [CITAT]),
    { sql: `DELETE FROM mejl WHERE mapp = ? AND message_id NOT IN (SELECT svar_pa FROM (SELECT svar_pa FROM mejl WHERE svar_pa <> '') x)`, params: [CITAT] },
    { sql: `DELETE FROM utkast WHERE skapad < ?`, params: [before] },
    { sql: `DELETE FROM larande WHERE skapad < ?`, params: [before] },
    { sql: `DELETE FROM provbank WHERE korning < ?`, params: [before] },
    { sql: `DELETE FROM vektor WHERE id NOT IN (SELECT id FROM mejl)`, params: [] },
  ]);
  return old.length;
}

/** The state key that marks a mail as sensitive. The key column holds at most 255 characters in MySQL. */
export const sensitiveKey = (messageId) => `kansligt:${messageId}`.slice(0, 255);

/** The Message-IDs of mails the sorter found sensitive (salaries, applications, authorities). */
export async function sensitiveIds(db) {
  return new Set((await db.query(`SELECT nyckel FROM lage WHERE nyckel LIKE 'kansligt:%'`)).map((r) => r.nyckel.slice(9)));
}

/** Deletes mails by Message-ID, with everything made from them: drafts, lessons, bench rows, vectors. */
export async function removeMails(db, messageIds) {
  const ids = [...new Set(messageIds)];
  for (let i = 0; i < ids.length; i += 90) {
    const part = ids.slice(i, i + 90);
    const marks = part.map(() => "?").join(", ");
    await db.batch([
      { sql: `DELETE FROM vektor WHERE id IN (SELECT id FROM mejl WHERE message_id IN (${marks}))`, params: part },
      ...sok(db).remove(`message_id IN (${marks})`, part),
      ...["mejl", "utkast", "larande", "provbank"].map((t) => ({ sql: `DELETE FROM ${t} WHERE message_id IN (${marks})`, params: part })),
    ]);
  }
  return ids.length;
}

// Senders that are a form and not a person.
const FORM = /^(no-?reply|do-?not-?reply|wordpress|formul[aä]r|form|kontaktformul[aä]r|webb?|web)([._+-][^@]*)?@/i;

/** Our answers to the mails, as Message-IDs. */
async function answersTo(db, ids) {
  const out = [];
  for (let i = 0; i < ids.length; i += 90) {
    const part = ids.slice(i, i + 90);
    out.push(...(await db.query(`SELECT message_id FROM mejl WHERE svar_pa IN (${part.map(() => "?").join(", ")})`, part)).map((r) => r.message_id));
  }
  return out;
}

/** Deletes mails with our answers to them. */
export async function removeThreads(db, messageIds) {
  const ids = [...messageIds];
  return ids.length ? removeMails(db, [...ids, ...(await answersTo(db, ids))]) : 0;
}

/**
  Every mail to or from an address, with our answers to them, removed from the archive.
  Returns how many mails. The mailbox itself is not touched.

  A mail through the contact form is from the form, with the visitor in svara_till. Mails archived
  before that column existed are found in two ways, both only when the sender is a form and the
  visitor is not known: we answered this person and nobody else, or the form is one of our own
  addresses (`egna`) and the address stands in the text. Another customer's mail is never taken.
*/
export async function erasePerson(db, address, { egna = [] } = {}) {
  const a = String(address ?? "").trim().toLowerCase();
  if (!/^[^\s@%]+@[^\s@%]+$/.test(a)) throw new Error("Adressen är ingen giltig e-postadress");
  // LIKE treats _ as any character, so the address is compared exactly here. D1 takes patterns of at
  // most 50 bytes, so a long address is searched by its beginning.
  let start = a;
  while (Buffer.byteLength(start) > 48) start = start.slice(0, -1);
  const rows = (await db.query(`SELECT message_id, svar_pa, riktning, fran, till, svara_till FROM mejl WHERE fran = ? OR svara_till = ? OR till LIKE ?`, [a, a, `%${start}%`]))
    .filter((r) => r.fran === a || r.svara_till === a || addresses(r.till).includes(a));
  const ids = rows.map((r) => r.message_id);
  const own = egna.map((e) => e.trim().toLowerCase()).filter((e) => e && e !== a);
  const asked = rows.filter((r) => r.riktning === "ut" && r.svar_pa && addresses(r.till).length === 1).map((r) => r.svar_pa);
  for (let i = 0; i < asked.length; i += 90) {
    const part = asked.slice(i, i + 90);
    const found = await db.query(`SELECT message_id, fran FROM mejl WHERE riktning = 'in' AND svara_till = '' AND message_id IN (${part.map(() => "?").join(", ")})`, part);
    ids.push(...found.filter((r) => own.includes(r.fran) || FORM.test(r.fran)).map((r) => r.message_id));
  }
  if (own.length) {
    const whole = new RegExp(`(?<![\\w.+-])${a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "i");
    const forms = await db.query(`SELECT message_id, text FROM mejl WHERE riktning = 'in' AND svara_till = '' AND fran IN (${own.map(() => "?").join(", ")}) AND LOWER(text) LIKE ?`, [...own, `%${start}%`]);
    ids.push(...forms.filter((r) => whole.test(r.text)).map((r) => r.message_id));
  }
  return removeThreads(db, new Set(ids));
}
