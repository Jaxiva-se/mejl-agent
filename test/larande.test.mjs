import { test } from "node:test";
import assert from "node:assert/strict";
import { grad, lardom, likhet, utanSignatur, words } from "../lib/larande.js";

test("likheten räknas på ord i ordning, utan frågemarkeringar", () => {
  assert.deepEqual(words("Hej Kim! [[FRÅGA: pris?]] Det går bra."), ["hej", "kim", "det", "går", "bra"]);
  assert.equal(likhet("Det går bra att byta.", "det går bra att byta"), 1);
  assert.equal(likhet("", ""), 1);
  assert.equal(likhet("Hej", ""), 0);
  assert.equal(likhet("ett två tre fyra", "fem sex sju åtta"), 0);
  // One word changed out of ten: still almost the same.
  assert.ok(likhet("a b c d e f g h i j", "a b c d e f g h i x") >= 0.9);
  // The same words in another order are not the same answer.
  assert.ok(likhet("a b c d", "d c b a") < 0.5);
});

test("graden säger vad som hände med utkastet", () => {
  assert.equal(grad({ atgard: "utkast", likhet: 0.95 }), "skickat nästan som det var");
  assert.equal(grad({ atgard: "utkast", likhet: 0.6 }), "ändrat");
  assert.equal(grad({ atgard: "utkast", likhet: 0.2 }), "omskrivet");
  assert.equal(grad({ atgard: "hoppa_over", likhet: 0 }), "missat svar");
});

test("lärdomen kommer genom verktyget, och ett trasigt svar blir ett fel", async () => {
  const calls = [];
  const reply = (res) => ({ beta: { messages: { async create(req) { calls.push(req); return res; } } } });
  const client = (input) => reply({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(input) }] });
  const out = await lardom({ client: client({ typ: "regel", lardom: " Byte går i mån av plats. ", regelforslag: "Byte av kurs går i mån av plats." }), model: "m", fraga: "F", utkast: "", skickat: "S" });
  assert.deepEqual(out, { typ: "regel", lardom: "Byte går i mån av plats.", regelforslag: "Byte av kurs går i mån av plats." });
  assert.equal(calls[0].output_config.format.type, "json_schema");
  assert.equal(calls[0].output_config.format.schema.additionalProperties, false);
  assert.match(calls[0].messages[0].content, /<utkast>\nAgenten skrev inget utkast/);
  await assert.rejects(lardom({ client: client({ typ: "påhittat" }), model: "m", fraga: "F", utkast: "U", skickat: "S" }), /ingen lärdom/);
  // A refusal, a cut-off answer and broken JSON become errors for that mail, not a crash.
  await assert.rejects(lardom({ client: reply({ stop_reason: "refusal", stop_details: { category: "cyber" }, content: [] }), model: "m", fraga: "F", utkast: "U", skickat: "S" }), /^Error: Modellen avböjde \(cyber\)$/);
  await assert.rejects(lardom({ client: reply({ stop_reason: "max_tokens", content: [{ type: "text", text: "{" }] }), model: "m", fraga: "F", utkast: "U", skickat: "S" }), /för långt/);
  await assert.rejects(lardom({ client: reply({ stop_reason: "end_turn", content: [{ type: "text", text: "inte json" }] }), model: "m", fraga: "F", utkast: "U", skickat: "S" }), /inget giltigt svar/);
});

test("veckonumret följer ISO, och en vecka utan lärdomar säger det", async () => {
  const { isoWeek, reportText } = await import("../lib/rapport.js");
  assert.equal(isoWeek(new Date("2026-11-30T06:00:00Z")), 49);
  assert.equal(isoWeek(new Date("2027-01-01T06:00:00Z")), 53);
  assert.equal(isoWeek(new Date("2027-01-04T06:00:00Z")), 1);
  const text = reportText({ utkast: 0, hoppade: 2, fel: 0, kategorier: [], grader: [], lardomar: [] }, undefined, { vecka: 1 });
  assert.match(text, /Inga utkast har jämförts med skickade svar än/);
  assert.doesNotMatch(text, /FÖRSLAG/);
});

test("kostnaden räknas per modell, och okända modeller sägs ut", async () => {
  const { cost } = await import("../lib/priser.js");
  const c = cost({ "claude-sonnet-5-5": { in: 1_000_000, ut: 100_000, cacheLas: 2_000_000, cacheSkriv: 100_000 }, "claude-haiku-5-5": { in: 2_000_000, ut: 0 }, "x-modell": { in: 5 } });
  // 2 + 1 + 0.2 + 0.25 + 0.2 = 3.65
  assert.deepEqual(c, { dollar: 3.65, unknown: ["x-modell"] });
});

test("rapporten visar träffsäkerhet med veckorna innan, och kostnad", async () => {
  const { reportText } = await import("../lib/rapport.js");
  const text = reportText({ utkast: 10, hoppade: 2, fel: 0, kategorier: [], grader: [], lardomar: [], traff: [{ bra: 6, alla: 10 }, { bra: 4, alla: 10 }, { bra: 0, alla: 0 }, { bra: 1, alla: 4 }], forbrukning: { "claude-sonnet-5-5": { anrop: 12 }, "claude-haiku-5-5": { anrop: 14 } }, kostnad: { dollar: 0.42, unknown: [] } }, undefined, { vecka: 50 });
  assert.match(text, /TRÄFFSÄKERHET\n- 60 % av utkasten skickades nästan som de var \(6 av 10 som jämförts\)\n- Veckorna innan, senaste först: 40 %, 25 %/);
  assert.match(text, /KOSTNAD\n- Uppskattat 0,42 dollar för 26 anrop till AI-tjänsten/);
});

test("brevlådorna: standard utan mappar, annars en per mapp med eget prefix", async () => {
  const { mailboxes } = await import("../brevlador.mjs");
  const { mkdtemp, mkdir, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = (await import("node:path")).default;
  const root = await mkdtemp(path.join(tmpdir(), "brevlador-"));
  assert.deepEqual(await mailboxes({ root, env: { MEJL_FRAN: "A <a@x.se>", MEJL_MAX: "30" } }), [
    { namn: "standard", dir: ".", prefix: "MEJL", aktiv: true, fran: "A <a@x.se>", uteslut: "", max: "30", utkastmapp: "", skickatmapp: "", egna: "", rapport_svar: "", spara_dagar: "", vektor: "", cogwork_org: "", cogwork_portal: "" },
  ]);
  await mkdir(path.join(root, "brevlador", "udc"), { recursive: true });
  await mkdir(path.join(root, "brevlador", "vilande"), { recursive: true });
  await writeFile(path.join(root, "brevlador", "udc", "brevlada.json"), JSON.stringify({ prefix: "UDC", fran: "UDC <info@udc.se>", max: 30, uteslut: "Löner" }));
  await writeFile(path.join(root, "brevlador", "vilande", "brevlada.json"), JSON.stringify({ prefix: "VILA", aktiv: false }));
  const list = await mailboxes({ root, env: { MEJL_FRAN: "ska inte användas" } });
  assert.deepEqual(list.map((b) => [b.namn, b.dir, b.prefix, b.fran, b.max, b.uteslut]), [["udc", "brevlador/udc", "UDC", "UDC <info@udc.se>", "30", "Löner"]]);
  assert.equal((await mailboxes({ root, only: "vilande" }))[0].namn, "vilande", "en vilande kan köras för hand");
  await writeFile(path.join(root, "brevlador", "udc", "brevlada.json"), JSON.stringify({ prefix: "udc-1" }));
  await assert.rejects(mailboxes({ root }), /prefix ska vara VERSALER/);
});

test("signaturen sist i svaret räknas inte som en ändring", () => {
  const sig = "Maria\nExempelbolaget | 08-123 456 78";
  assert.equal(utanSignatur("Hej!\n\nJa, det går bra.\n\nMaria\nExempelbolaget  |\n08-123 456 78\n", sig), "Hej!\n\nJa, det går bra.");
  assert.equal(utanSignatur("Maria Exempelbolaget 08-123 456 78 är vår kontakt.", sig), "Maria Exempelbolaget 08-123 456 78 är vår kontakt.");
  assert.equal(utanSignatur("Hej", ""), "Hej");
});

test("rapporten visar svar som agenten har sparat", async () => {
  const { reportText } = await import("../lib/rapport.js");
  const t = reportText({ utkast: 1, hoppade: 0, fel: 0, grader: [], traff: [], forbrukning: {}, kategorier: [], lardomar: [] }, null, { vecka: 1, nyaSvar: ["Presentkort gäller i två år."] });
  assert.match(t, /SVAR SOM AGENTEN HAR SPARAT\n.+\n- Presentkort gäller i två år\./);
});
