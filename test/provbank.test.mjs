import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { open, saveMail } from "../lib/db.js";
import { bench, benchText, patternsOnly, rejudge } from "../provbank.mjs";
import { patterns } from "../lib/bedomning.js";
import { reportText } from "../lib/rapport.js";

function fakeAi(answer) {
  const calls = [];
  return {
    calls,
    beta: { messages: { async create(req) { calls.push(req); return { stop_reason: "end_turn", model: req.model, usage: { input_tokens: 1000, output_tokens: 100 }, content: [{ type: "text", text: JSON.stringify(answer(req)) }] }; } } },
  };
}

const NOW = new Date("2025-06-01T00:00:00Z");

const mail = (id, riktning, datum, text, svarPa = "") => ({ messageId: id, svarPa, riktning, mapp: riktning === "in" ? "INBOX" : "Sent", uid: 1, fran: "x", till: "y", amne: "Byte av kurs", datum, text });

test("provbänken visar aldrig frågans eget svar eller senare svar, och sparar resultatet", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "provbank-"));
  const env = { MEJL_DB: path.join(dir, "a.sqlite"), MEJL_KUNSKAP: dir, MEJL_REGLER: path.join(dir, "r.md"), MEJL_MALLAR: dir, MEJL_SORTERA_MODELL: "av", MEJL_KALLOR: path.join(dir, "k.txt") };
  await writeFile(path.join(dir, "v.md"), "# Exempelbolaget\n");
  const db = await open(env);
  await saveMail(db, [
    mail("<q1>", "in", "2025-01-10T10:00:00Z", "Hej, kan jag byta kurs från salsa till bachata nu i vår?"),
    mail("<a1>", "ut", "2025-01-11T10:00:00Z", "Hej! Ja, du kan byta kurs i mån av plats. Vänliga hälsningar", "<q1>"),
    mail("<q2>", "in", "2025-03-10T10:00:00Z", "Hej, går det att byta kurs från salsa till zouk?"),
    mail("<a2>", "ut", "2025-03-11T10:00:00Z", "Hej! Byte går bra i mån av plats, säg vilken grupp. Vänliga hälsningar", "<q2>"),
  ]);
  await db.close();
  const ai = fakeAi((req) =>
    req.output_config?.format?.schema?.properties?.bedomning
      ? { bedomning: "samma", skal: "Samma besked om byte i mån av plats." }
      : { atgard: "utkast", kategori: "byte av kurs", svar: "Hej! Ja, du kan byta kurs i mån av plats. Vänliga hälsningar", skal: "Tidigare svar." },
  );
  const lines = [];
  const s = await bench({ env, ai, antal: 10, now: NOW, log: (l) => lines.push(l) });
  assert.equal(s.antal, 2);
  assert.deepEqual(s.bedomningar, { samma: 2 });
  const prompts = ai.calls.filter((c) => !c.output_config?.format?.schema?.properties?.bedomning).map((c) => JSON.stringify(c.messages));
  const forQ1 = prompts.find((p) => p.includes("bachata nu i vår") && p.includes("Mejlet som ska besvaras") && p.indexOf("bachata nu i vår") > p.indexOf("Mejlet som ska besvaras"));
  const forQ2 = prompts.find((p) => p.indexOf("till zouk") > p.indexOf("Mejlet som ska besvaras"));
  // q1 is the oldest: nothing earlier to lean on, and never its own answer.
  assert.match(forQ1, /Inga liknande frågor/);
  // q2 may see q1 and its answer, which were sent before, but not its own answer.
  assert.match(forQ2, /bachata nu i vår/);
  assert.doesNotMatch(forQ2, /säg vilken grupp/);
  const db2 = await open(env);
  const rows = await db2.query("SELECT message_id, grad, bedomning, bedomning_skal FROM provbank ORDER BY message_id");
  await db2.close();
  assert.equal(rows.length, 2);
  assert.ok(rows.some((r) => r.grad === "skickat nästan som det var"));
  assert.ok(rows.every((r) => r.bedomning === "samma" && r.bedomning_skal.includes("byte")));
  assert.match(lines.join("\n"), /Provbänken: 2 gamla frågor/);
});

test("provbänkens text jämför med förra gången", () => {
  const t = benchText({ antal: 4, medel: 61, grader: { "ändrat": 3, "missat svar": 1 }, bedomningar: { samma: 2, delvis: 1, missat: 1 }, kostnad: 0.5, fel: 0 }, { medel: 55, antal: 4, bedomningar: { samma: 1, annat: 2, missat: 1 } });
  assert.match(t, /- samma: 2 \(50 %\)/);
  assert.match(t, /Förra gången: samma 1, frågar 0, delvis 0, annat 2, missat 1/);
  assert.match(t, /61 % \(förra gången 55 % på 4 frågor\)/);
  assert.match(t, /- ändrat: 3 \(75 %\)/);
  assert.match(t, /0,50 dollar/);
});

test("en gammal provbank-tabell får de nya kolumnerna", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "provbank-mig-"));
  const file = path.join(dir, "a.sqlite");
  const { DatabaseSync } = await import("node:sqlite");
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE provbank (id INTEGER PRIMARY KEY, korning TEXT NOT NULL, message_id TEXT NOT NULL, kategori TEXT NOT NULL DEFAULT '', atgard TEXT NOT NULL, likhet REAL NOT NULL, grad TEXT NOT NULL, utkast TEXT NOT NULL DEFAULT '', modell TEXT NOT NULL DEFAULT '')`);
  old.close();
  const db = await open({ MEJL_DB: file });
  await db.query(`INSERT INTO provbank (korning, message_id, atgard, likhet, grad, bedomning) VALUES ('k', 'm', 'utkast', 0.5, 'ändrat', 'samma')`);
  await db.close();
  const again = await open({ MEJL_DB: file });
  assert.equal((await again.query("SELECT bedomning FROM provbank"))[0].bedomning, "samma");
  await again.close();
});

test("mönstren i skälen: delvis och annat sammanfattas, maskerat, och syns i texten", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "provbank-monster-"));
  const env = { MEJL_DB: path.join(dir, "a.sqlite"), MEJL_KUNSKAP: dir, MEJL_REGLER: path.join(dir, "r.md"), MEJL_MALLAR: dir, MEJL_SORTERA_MODELL: "av", MEJL_KALLOR: path.join(dir, "k.txt"), MEJL_BEDOM_MODELL: "claude-opus-5-5" };
  await writeFile(path.join(dir, "v.md"), "# Exempelbolaget\n");
  const db = await open(env);
  await saveMail(db, [
    mail("<q1>", "in", "2025-01-10T10:00:00Z", "Hej, kan jag byta kurs från salsa till bachata nu i vår?"),
    mail("<a1>", "ut", "2025-01-11T10:00:00Z", "Hej! Ja, du kan byta kurs i mån av plats. Vänliga hälsningar", "<q1>"),
    mail("<q2>", "in", "2025-03-10T10:00:00Z", "Hej, går det att byta kurs från salsa till zouk?"),
    mail("<a2>", "ut", "2025-03-11T10:00:00Z", "Hej! Byte går bra i mån av plats, säg vilken grupp. Vänliga hälsningar", "<q2>"),
  ]);
  await db.close();
  const ai = fakeAi((req) => {
    const props = req.output_config?.format?.schema?.properties ?? {};
    if (props.monster) return { monster: [{ monster: "Priset för byte saknas", antal: 2, atgard: "kunskap", forslag: "Lägg in vad ett byte kostar." }] };
    if (props.bedomning) return { bedomning: "delvis", skal: "Facit nämner avgift, ring 070-123 45 67." };
    return { atgard: "utkast", kategori: "byte av kurs", svar: "Hej! Ja, du kan byta.", skal: "x" };
  });
  const lines = [];
  const s = await bench({ env, ai, antal: 10, now: NOW, log: (l) => lines.push(l) });
  assert.equal(s.monster.length, 1);
  const call = ai.calls.find((c) => c.output_config?.format?.schema?.properties?.monster);
  assert.equal(call.model, "claude-opus-5-5");
  // Each question is answered as on the day it came.
  assert.ok(ai.calls.some((c) => /Dagens datum: 2025-01-10/.test(JSON.stringify(c.messages))));
  assert.ok(ai.calls.some((c) => /Dagens datum: 2025-03-10/.test(JSON.stringify(c.messages))));
  assert.doesNotMatch(JSON.stringify(call.messages), /070-123 45 67/);
  assert.match(lines.join("\n"), /Priset för byte saknas\*\* \(2, lägg till i kunskapen\)/);
  // Only the patterns, again, for the same run.
  const again = await patternsOnly({ env, ai, log: () => {} });
  assert.equal(again[0].atgard, "kunskap");
  const db2 = await open(env);
  const { getState } = await import("../lib/db.js");
  const senaste = JSON.parse(await getState(db2, "provbank:senaste"));
  await db2.close();
  assert.equal(senaste.monster[0].monster, "Priset för byte saknas");
});

test("mönstren tål ett tomt urval och konstiga svar", async () => {
  assert.deepEqual(await patterns({ client: null, model: "m", skal: [] }), []);
  const ai = fakeAi(() => ({ monster: [{ monster: "X", antal: 0, atgard: "okänt", forslag: "Y" }, { monster: "", antal: 1, atgard: "regel", forslag: "" }] }));
  assert.deepEqual(await patterns({ client: ai, model: "m", skal: [{ bedomning: "annat", skal: "s" }] }), [{ monster: "X", antal: 1, atgard: "inget", forslag: "Y" }]);
});

test("veckorapporten tar med provbänken och dess mönster", () => {
  const stats = { utkast: 3, hoppade: 1, fel: 0, grader: [], traff: [], forbrukning: {}, kategorier: [], lardomar: [] };
  const t = reportText(stats, null, { vecka: 50, provbank: { korning: "2026-12-08T15:46:30Z", antal: 50, bedomningar: { samma: 3, delvis: 29, annat: 13, missat: 5 }, monster: [{ monster: "Bokningar finns bara i bokningssystemet", antal: 9, atgard: "koppling", forslag: "Koppla in bokningarna när det går." }] } });
  assert.match(t, /PROVBÄNKEN 2026-12-08/);
  assert.match(t, /- Delvis: 29 \(58 %\)/);
  assert.match(t, /1\. Bokningar finns bara i bokningssystemet \(9, finns i ett annat system\)/);
  assert.doesNotMatch(reportText(stats, null, { vecka: 50 }), /PROVBÄNKEN/);
});

test("samma frågor varje gång, jämförelse fråga för fråga, sorteringen först, och ny bedömning", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "provbank-urval-"));
  const env = { MEJL_DB: path.join(dir, "a.sqlite"), MEJL_KUNSKAP: dir, MEJL_REGLER: path.join(dir, "r.md"), MEJL_MALLAR: dir, MEJL_KALLOR: path.join(dir, "k.txt") };
  const pair = (n, year = 2025) => [
    mail(`q${n}`, "in", `${year}-03-0${n}T10:00:00Z`, `Fråga nummer ${n}: hur gör jag för att byta kurs hos er i vår?`),
    mail(`a${n}`, "ut", `${year}-03-0${n}T12:00:00Z`, "Hej! Byte går bra i mån av plats. Vänliga hälsningar", `q${n}`),
  ];
  const save = async (...mails) => { const db = await open(env); await saveMail(db, mails.flat()); await db.close(); };
  await save(pair(1), pair(2), pair(3), pair(9, 2019));
  let verdict = "delvis";
  const ai = fakeAi((req) => {
    const props = req.output_config.format.schema.properties;
    const text = JSON.stringify(req.messages);
    if (props.svar_behovs) return { svar_behovs: !/nummer 3/.test(text), kategori: "byte", skal: "Inget svar väntas.", kansligt: false };
    if (props.monster) return { monster: [] };
    if (props.bedomning) return { bedomning: verdict, skal: "x" };
    return { atgard: "utkast", kategori: "byte", svar: "Hej! Byte går bra.", skal: "x" };
  });
  const run = (day) => bench({ env, ai, antal: 3, now: new Date(`2025-06-0${day}T00:00:00Z`), log: () => {} });
  const first = await run(1);
  assert.deepEqual(first.bedomningar, { delvis: 2, missat: 1 }, "frågan från 2019 är för gammal");
  assert.equal(first.sorterade, 1);
  assert.equal(first.jamfort, null);

  // New mail in the archive does not change which questions are asked.
  await save(pair(4), pair(5), pair(6));
  verdict = "fraga";
  const second = await run(2);
  assert.deepEqual(second.jamfort, { gemensamma: 3, battre: 2, samre: 0 });

  // The saved drafts judged again, with no new drafts.
  verdict = "samma";
  const before = ai.calls.filter((c) => c.output_config.format.schema.properties.atgard).length;
  const again = await rejudge({ env, ai, log: () => {} });
  assert.deepEqual(again.bedomningar, { samma: 2, missat: 1 });
  assert.equal(ai.calls.filter((c) => c.output_config.format.schema.properties.atgard).length, before);
  const db = await open(env);
  const [skipped] = await db.query("SELECT bedomning_skal FROM provbank WHERE atgard = 'hoppa_over' LIMIT 1");
  await db.close();
  assert.match(skipped.bedomning_skal, /^Stoppad av sorteringen/);
});

test("nytt urval tar andra frågor, och utan bedömning räknas inget som missat", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "provbank-nytt-"));
  const env = { MEJL_DB: path.join(dir, "a.sqlite"), MEJL_KUNSKAP: dir, MEJL_REGLER: path.join(dir, "r.md"), MEJL_MALLAR: dir, MEJL_BEDOM_MODELL: "av", MEJL_KALLOR: path.join(dir, "k.txt") };
  const db = await open(env);
  await saveMail(db, Array.from({ length: 12 }, (_, i) => [
    mail(`<n${i}>`, "in", "2025-01-10T10:00:00Z", `Hej, kan jag byta kurs från salsa till bachata, grupp ${i}?`),
    mail(`<s${i}>`, "ut", "2025-01-11T10:00:00Z", "Hej! Ja, du kan byta kurs i mån av plats.", `<n${i}>`),
  ]).flat());
  await db.close();
  const ai = fakeAi((req) => (req.output_config.format.schema.properties.svar_behovs ? { svar_behovs: false, kategori: "x", skal: "x" } : {}));
  const lines = [];
  const ids = async (o) => {
    const { korning } = await bench({ env, ai, antal: 5, log: (l) => lines.push(l), ...o });
    const d = await open(env);
    const rows = await d.query("SELECT message_id FROM provbank WHERE korning = ?", [korning]);
    await d.close();
    return new Set(rows.map((r) => r.message_id));
  };
  const first = await ids({ now: NOW });
  const second = await ids({ now: new Date(NOW.getTime() + 1000), nytt: true });
  assert.equal(second.size, 5);
  assert.ok([...second].every((id) => !first.has(id)));
  // More than the rest of the archive: the old ones fill up.
  assert.equal((await ids({ now: new Date(NOW.getTime() + 2000), nytt: true, antal: 10 })).size, 10);
  assert.doesNotMatch(lines.join("\n"), /Säger utkastet samma sak/);
  assert.match(lines.join("\n"), /stoppades 5 redan av sorteringen/);
  // The judge is turned on afterwards: the skipped ones count as missed.
  const nu = await rejudge({ env: { ...env, MEJL_BEDOM_MODELL: "claude-x" }, ai, log: () => {} });
  assert.deepEqual(nu.bedomningar, { missat: 10 });
});
