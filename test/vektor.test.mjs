import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { open, saveMail, similarAnswered } from "../lib/db.js";
import { ftsQuery } from "../lib/text.js";
import { makeSearch, merge, nearest, pack, unpack } from "../lib/vektor.js";

// A stand-in for the embedding model: which of a few ideas the text is about.
const IDEAS = [/pengar|återbetal|refund/i, /byt|annan kurs/i, /parker/i];
const fakeEmbed = async (texts) => texts.map((t) => IDEAS.map((r) => (r.test(t) ? 1 : 0.01)));

test("vektorer packas till int8 och hittar närmast först", () => {
  const v = unpack(pack([3, 4]));
  assert.deepEqual([...v], [76, 102]);
  const all = [{ id: 1, v: unpack(pack([1, 0])) }, { id: 2, v: unpack(pack([0, 1])) }, { id: 3, v: unpack(pack([1, 1])) }];
  assert.deepEqual(nearest(all, [1, 0.1]).map((x) => x.id), [1, 3]);
  assert.deepEqual(merge([{ id: 1 }, { id: 2 }], [{ id: 2 }, { id: 9 }], 3).map((x) => x.id), [1, 2, 9]);
});

test("sökningen på innebörd hittar samma fråga med andra ord, och faller tillbaka på ord", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "vektor-"));
  const env = { MEJL_DB: path.join(dir, "a.sqlite"), MEJL_VEKTOR: "på" };
  const db = await open(env);
  const m = (id, riktning, datum, amne, text, svarPa = "") => ({ messageId: id, svarPa, riktning, mapp: riktning === "in" ? "INBOX" : "Sent", uid: 1, fran: "x", till: "y", amne, datum, text });
  await saveMail(db, [
    m("<q1>", "in", "2025-01-10", "Avanmälan", "Kan jag få återbetalning om jag hoppar av?"),
    m("<a1>", "ut", "2025-01-11", "Re: Avanmälan", "Efter terminsstart återbetalar vi inte.", "<q1>"),
    m("<q2>", "in", "2025-02-10", "Parkering", "Var kan man parkera?"),
    m("<a2>", "ut", "2025-02-11", "Re: Parkering", "På gatan utanför.", "<q2>"),
  ]);
  const logs = [];
  const search = await makeSearch(db, env, { embed: fakeEmbed, log: (l) => logs.push(l), similarAnswered, ftsQuery });
  assert.equal(search.indexerade, 2);
  const hits = await search.find({ amne: "Fråga", text: "Får jag pengarna tillbaka?", messageId: "<ny>" });
  assert.equal(hits[0].svar, "Efter terminsstart återbetalar vi inte.");
  // Nothing new to index the second time.
  assert.equal((await makeSearch(db, env, { embed: fakeEmbed, similarAnswered, ftsQuery })).indexerade, 0);
  // A broken embedding service: words only, and the run goes on.
  const broken = await makeSearch(db, env, { embed: async () => { throw new Error("nere"); }, log: (l) => logs.push(l), similarAnswered, ftsQuery });
  assert.deepEqual((await broken.find({ amne: "Parkering", text: "parkera", messageId: "<ny2>" })).map((h) => h.svar), ["På gatan utanför."]);
  // Off by default.
  assert.equal((await makeSearch(db, {}, { embed: fakeEmbed, similarAnswered, ftsQuery })).indexerade, 0);
  await db.close();
});
