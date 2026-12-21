/*
  Sökning på innebörd: varje kundfråga i arkivet får en vektor från en flerspråkig
  inbäddningsmodell i Cloudflare Workers AI (bge-m3). En ny fråga hittar då tidigare frågor som
  betyder samma sak med andra ord ("pengarna tillbaka" och "återbetalning"), utöver ordsökningen.

  Vektorerna ligger i samma D1-databas (tabellen vektor), som 1024 tal i int8, och jämförs i
  körningen. Det räcker gott för några tiotusen mejl och kostar inget extra. (Vectorize
  gratisnivå rymmer bara runt 5 000 frågor med den här modellen.)

  Slås på med MEJL_VEKTOR:
  - på eller cloudflare   Workers AI (bge-m3). Cloudflare-nyckeln behöver Workers AI: Read.
  - openai                OpenAI (text-embedding-3-small) med OPENAI_API_KEY.
  - mistral               Mistral (mistral-embed) med MISTRAL_API_KEY.
  Vektorerna ligger då i den databas agenten använder, vilken det än är. Byts modellen tas de
  gamla vektorerna bort och arkivet indexeras om. Arkivet indexeras lite i taget i varje körning
  (MEJL_VEKTOR_PER_KORNING, 400).
*/
import { SERVICES, chatEmbeddings } from "./ai.js";
import { mask } from "./maska.js";

export const MODEL = "@cf/baai/bge-m3";

/** Embeddings for texts via the Workers AI REST API. */
export function workersAi({ accountId, token, fetchImpl = fetch }) {
  return async function embed(texts) {
    const res = await fetchImpl(`https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${MODEL}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ text: texts }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) throw new Error(`Workers AI: ${(data.errors ?? []).map((e) => e.message).join("; ") || `HTTP ${res.status}`}`);
    return data.result.data;
  };
}

/**
  The embedding model MEJL_VEKTOR chose: { modell, embed }, or null when meaning search is off.
  Throws when the value is unknown or the key is missing.
*/
export function embedder(env = process.env, { fetchImpl = fetch } = {}) {
  const modell = vectorModel(env);
  if (!modell) return null;
  const v = env.MEJL_VEKTOR.trim().toLowerCase();
  if (modell === MODEL) {
    if (!env.CLOUDFLARE_ACCOUNT_ID || !env.CLOUDFLARE_API_TOKEN) throw new Error("CLOUDFLARE_ACCOUNT_ID och CLOUDFLARE_API_TOKEN behövs för MEJL_VEKTOR=" + v);
    return { modell: MODEL, embed: workersAi({ accountId: env.CLOUDFLARE_ACCOUNT_ID, token: env.CLOUDFLARE_API_TOKEN, fetchImpl }) };
  }
  const s = SERVICES[v];
  if (!env[s.nyckel]) throw new Error(`${s.nyckel} behövs för MEJL_VEKTOR=${v}`);
  return { modell, embed: chatEmbeddings({ name: v, url: s.url, key: env[s.nyckel], model: modell, fetchImpl }) };
}

/** The embedding model's name for MEJL_VEKTOR, "" when off. */
export function vectorModel(env = process.env) {
  const v = (env.MEJL_VEKTOR || "").trim().toLowerCase();
  if (!v || v === "av") return "";
  const modell = { på: MODEL, cloudflare: MODEL, openai: "text-embedding-3-small", mistral: "mistral-embed" }[v];
  if (!modell) throw new Error(`MEJL_VEKTOR kan vara på, cloudflare, openai, mistral eller av, inte ${v}`);
  return modell;
}

/** Vectors from another model cannot be compared: clear them when the model changes. */
export async function checkModel(db, modell) {
  const [row] = await db.query(`SELECT varde FROM lage WHERE nyckel = 'vektor:modell'`);
  if (row?.varde === modell) return false;
  if (row) await db.query(`DELETE FROM vektor`);
  await db.query(`INSERT INTO lage (nyckel, varde) VALUES ('vektor:modell', ?) ON CONFLICT (nyckel) DO UPDATE SET varde = excluded.varde`, [modell]);
  return Boolean(row);
}

/** A unit vector as int8 in base64, and back. */
export function pack(values) {
  const norm = Math.hypot(...values) || 1;
  const q = Int8Array.from(values, (x) => Math.max(-127, Math.min(127, Math.round((x / norm) * 127))));
  return Buffer.from(q.buffer).toString("base64");
}
export function unpack(b64) {
  const b = Buffer.from(b64, "base64");
  return new Int8Array(b.buffer, b.byteOffset, b.length);
}
function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s / (127 * 127);
}

/** The text a question is embedded by: subject and the start of the mail, masked. */
export const questionText = (amne, text) => mask(`${amne}\n${String(text).slice(0, 2000)}`);

/** Embeds customer questions not indexed yet, oldest id first, at most `max`. Returns how many. */
export async function indexArchive(db, embed, { max = 400, batch = 50 } = {}) {
  const rows = await db.query(
    `SELECT id, amne, text FROM mejl WHERE riktning = 'in' AND text <> '' AND id NOT IN (SELECT id FROM vektor) ORDER BY id LIMIT ?`,
    [max],
  );
  for (let i = 0; i < rows.length; i += batch) {
    const part = rows.slice(i, i + batch);
    const vectors = await embed(part.map((r) => questionText(r.amne, r.text)));
    await db.batch(part.map((r, j) => ({ sql: `INSERT INTO vektor (id, v) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET v = excluded.v`, params: [r.id, pack(vectors[j])] })));
  }
  return rows.length;
}

/** All vectors, loaded once per run, in pages so one answer from D1 stays small. */
export async function loadVectors(db, { page = 2000 } = {}) {
  const out = [];
  let last = 0;
  for (;;) {
    const rows = await db.query(`SELECT id, v FROM vektor WHERE id > ? ORDER BY id LIMIT ?`, [last, page]);
    for (const r of rows) out.push({ id: Number(r.id), v: unpack(r.v) });
    if (rows.length < page) return out;
    last = Number(rows.at(-1).id);
  }
}

/** The ids of the questions closest in meaning, best first. */
export function nearest(vectors, query, { limit = 20, min = 0.5 } = {}) {
  const q = unpack(pack(query));
  return vectors
    .map((x) => ({ id: x.id, score: dot(q, x.v) }))
    .filter((x) => x.score >= min)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

/** Answered questions among the ids, in the order given, like similarAnswered. */
export async function answeredByIds(db, ids, { notMessageId = "", fore = "9999", limit = 5 } = {}) {
  if (!ids.length) return [];
  const rows = await db.query(
    `SELECT f.id AS id, f.amne AS amne, f.datum AS datum, f.text AS fraga,
            (SELECT s.text FROM mejl s WHERE s.svar_pa = f.message_id AND s.riktning = 'ut' ORDER BY s.datum LIMIT 1) AS svar
       FROM mejl f
      WHERE f.id IN (${ids.map(() => "?").join(", ")}) AND f.message_id <> ?
        AND EXISTS (SELECT 1 FROM mejl s WHERE s.svar_pa = f.message_id AND s.riktning = 'ut' AND s.datum < ?)`,
    [...ids, notMessageId, fore],
  );
  const byId = new Map(rows.map((r) => [Number(r.id), r]));
  return ids.map((id) => byId.get(id)).filter(Boolean).slice(0, limit);
}

/** Meaning matches first, then word matches, without repeats. */
export function merge(meaning, words, limit = 5) {
  const seen = new Set();
  const out = [];
  for (const r of [...meaning.slice(0, 3), ...words, ...meaning.slice(3)]) {
    if (seen.has(Number(r.id))) continue;
    seen.add(Number(r.id));
    out.push(r);
    if (out.length === limit) break;
  }
  return out;
}

/**
  The search the agent uses for earlier answers: words (FTS) always, and meaning when it is on.
  Indexes part of the archive first. Any failure in the meaning part falls back to words only.
  Returns find({ amne, text, messageId, fore }) and the number indexed this run.
*/
export async function makeSearch(db, env, { embed, log = () => {}, similarAnswered, ftsQuery }) {
  const words = ({ amne, text, messageId, fore }) => similarAnswered(db, ftsQuery(`${amne} ${text}`), { notMessageId: messageId, fore });
  let vectors = null;
  let indexerade = 0;
  try {
    const modell = vectorModel(env);
    if (!modell) return { find: words, indexerade: 0 };
    // A test hands in its own embed; the model name still decides whether old vectors stay.
    embed ??= embedder(env).embed;
    if (await checkModel(db, modell)) log(`Ny modell för sökningen på innebörd (${modell}): arkivet indexeras om`);
    indexerade = await indexArchive(db, embed, { max: Number(env.MEJL_VEKTOR_PER_KORNING || 400) });
    vectors = await loadVectors(db);
  } catch (e) {
    log(`Sökningen på innebörd är av i den här körningen: ${e.message}`);
  }
  if (!vectors?.length) return { find: words, indexerade };
  return {
    indexerade,
    antal: vectors.length,
    async find(q) {
      const byWords = await words(q);
      try {
        const [v] = await embed([questionText(q.amne, q.text)]);
        // Many of the closest questions may be unanswered: go on down the list until enough have an answer.
        const ids = nearest(vectors, v, { limit: 400 }).map((x) => x.id);
        const found = [];
        for (let i = 0; i < ids.length && found.length < 5; i += 80) found.push(...(await answeredByIds(db, ids.slice(i, i + 80), { notMessageId: q.messageId, fore: q.fore })));
        return merge(found.slice(0, 5), byWords);
      } catch {
        return byWords;
      }
    },
  };
}
