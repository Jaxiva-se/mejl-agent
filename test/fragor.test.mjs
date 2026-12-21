import { test } from "node:test";
import assert from "node:assert/strict";
import { allmannaSvar, fragor, lagg, namnIHalsning, RUTA_SLUT, RUTA_START, svarPaFragor, utanFragor } from "../lib/fragor.js";
import { words } from "../lib/larande.js";

test("frågorna samlas i en ruta överst, och texten till kunden står hel under", () => {
  const { text, svar, fragor: lista } = lagg("[[FRÅGA: Finns det plats i Salsa 1?]]\n- [[FRÅGA: Vilket pris gäller?]]\n\nHej Dan,\n\nDet går bra att byta.\n\nHälsningar");
  assert.deepEqual(lista, ["Finns det plats i Salsa 1?", "Vilket pris gäller?"]);
  assert.equal(svar, "Hej Dan,\n\nDet går bra att byta.\n\nHälsningar");
  assert.equal(text, `${RUTA_START}\n1. Finns det plats i Salsa 1?\n2. Vilket pris gäller?\n${RUTA_SLUT}\n\n${svar}`);
});

test("en fråga inne i en mening lämnar en hänvisning med rätt nummer", () => {
  const { svar, fragor: lista } = lagg("[[FRÅGA: Datum?]]\nHej!\n\n[[FRÅGA: datum]] kl [[FRÅGA: tid]]\n\nKursen startar [[FRÅGA: när]].");
  assert.equal(lista.length, 4);
  assert.equal(svar, "Hej!\n\n[[se fråga 2]] kl [[se fråga 3]]\n\nKursen startar [[se fråga 4]].");
});

test("utan frågor lämnas svaret som det är, och bara frågor ger bara rutan", () => {
  assert.deepEqual(lagg("Hej!\n\nDet går bra."), { text: "Hej!\n\nDet går bra.", svar: "Hej!\n\nDet går bra.", fragor: [] });
  const only = lagg("[[FRÅGA: Vad gäller?]]");
  assert.equal(only.svar, "");
  assert.equal(only.text, `${RUTA_START}\n1. Vad gäller?\n${RUTA_SLUT}`);
});

test("jämförelsen räknar inte frågor och hänvisningar som ord", () => {
  assert.equal(utanFragor("Hej [[se fråga 1]] och [[FRÅGA: x]]").replace(/\s+/g, " ").trim(), "Hej och");
  assert.deepEqual(words("Start [[se fråga 2]] i januari"), ["start", "i", "januari"]);
  assert.deepEqual(fragor("[[ fråga : liten ]]"), ["liten"]);
});

test("bara allmänna svar på kända frågor sparas, en gång var, utan kundens uppgifter", () => {
  const raw = { svar: [
    { fraga: 1, regel: "Parkering finns i parkeringshuset – på Storgatan.", allmant: true },
    { fraga: 1, regel: "Dubblett", allmant: true },
    { fraga: 2, regel: "Kunden får byta.", allmant: false },
    { fraga: 3, regel: "Okänd fråga.", allmant: true },
    { fraga: 2, regel: "Ring kunden på 070-123 45 67.", allmant: true },
  ] };
  assert.deepEqual(allmannaSvar(raw, 2, { kund: "Ring mig på 070 123 45 67" }), ["Parkering finns i parkeringshuset, på Storgatan."]);
  // The business's own address may stay; the customer's may not.
  assert.deepEqual(allmannaSvar({ svar: [{ fraga: 1, regel: "Mejla kurs@exempel.se.", allmant: true }] }, 1, { kund: "från anna@example.com" }), ["Mejla kurs@exempel.se."]);
  assert.deepEqual(allmannaSvar({ svar: [{ fraga: 1, regel: "Svara anna@example.com.", allmant: true }] }, 1, { kund: "från Anna@example.com" }), []);
  assert.deepEqual(allmannaSvar({ svar: [{ fraga: 1, regel: "Personnummer 19900101-1234.", allmant: true }] }, 1), []);
  assert.deepEqual(allmannaSvar(null, 1), []);
});

test("svaren läses med strukturerat svar, och ett trasigt svar blir ett fel", async () => {
  const calls = [];
  const client = (out) => ({ beta: { messages: { async create(req) { calls.push(req); return { stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(out) }] }; } } } });
  const out = await svarPaFragor({ client: client({ svar: [{ fraga: 1, regel: "Kursen kostar 1 200 kr.", allmant: true }] }), model: "m", fragor: ["Pris?"], utkast: "Hej", skickat: "Hej, den kostar 1 200 kr. Ring 08-123 456 78." });
  assert.deepEqual(out, ["Kursen kostar 1 200 kr."]);
  assert.equal(calls[0].output_config.format.type, "json_schema");
  assert.match(calls[0].messages[0].content, /<fragor>\n1\. Pris\?\n<\/fragor>/);
  assert.match(calls[0].messages[0].content, /\[telefon\]/, "det skickade svaret maskeras");
  await assert.rejects(svarPaFragor({ client: client({ x: 1 }), model: "m", fragor: ["Pris?"], utkast: "", skickat: "" }));
});

test("en fråga på egen rad längre ner blir kvar som hänvisning, så luckan syns", () => {
  const { svar, fragor: lista } = lagg("[[FRÅGA: Pris?]]\nHej X,\n\nTack för ditt mejl.\n\n[[FRÅGA: svar på klagomålet]]\n\nVänliga hälsningar");
  assert.deepEqual(lista, ["Pris?", "svar på klagomålet"]);
  assert.equal(svar, "Hej X,\n\nTack för ditt mejl.\n\n[[se fråga 2]]\n\nVänliga hälsningar");
});

test("kundens nummer känns igen med +46 och med 0, och avsändaren och namnet räknas som kundens", () => {
  const rule = (regel) => ({ svar: [{ fraga: 1, regel, allmant: true }] });
  assert.deepEqual(allmannaSvar(rule("Ring 070-123 45 67."), 1, { kund: "Hälsningar, +46 70 123 45 67" }), []);
  assert.deepEqual(allmannaSvar(rule("Ring +46 70 123 45 67."), 1, { kund: "Ring 070-123 45 67" }), []);
  assert.deepEqual(allmannaSvar(rule("Ring kontoret på 08-123 456 78."), 1, { kund: "Ring 070-123 45 67" }), ["Ring kontoret på 08-123 456 78."]);
  assert.deepEqual(allmannaSvar(rule("Svara anna@example.com."), 1, { kund: "anna@example.com\nHej, vill avboka" }), []);
  assert.deepEqual(allmannaSvar(rule("Anna Svensson får full återbetalning."), 1, { namn: namnIHalsning("Hej Anna Svensson,\n\nTack") }), []);
  assert.deepEqual(namnIHalsning("Hej och tack för ditt mejl!"), []);
  assert.deepEqual(namnIHalsning("Hej Dan :)"), ["dan"]);
  assert.deepEqual(namnIHalsning("Tack för ditt mejl, Dan"), []);
});

test("en fråga som slutar med en maskerad uppgift läses hel", () => {
  assert.deepEqual(lagg("Hej,\n\n[[FRÅGA: ska kunden ringa [telefon]]]\n\nHälsningar").fragor, ["ska kunden ringa [telefon]"]);
  assert.deepEqual(lagg("A [[FRÅGA: ett?]] och [[FRÅGA: två [namn] tre?]]").fragor, ["ett?", "två [namn] tre?"]);
});

test("svaren på frågorna bedöms mot reglerna och dagens datum", async () => {
  let asked;
  const client = { beta: { messages: { async create(req) { asked = req; return { stop_reason: "end_turn", content: [{ type: "text", text: '{"svar":[]}' }] }; } } } };
  await svarPaFragor({ client, model: "m", fragor: ["När släpps drop-in?"], utkast: "u", skickat: "s", regler: "- Drop-in släpps vid terminsstart.", now: new Date("2026-12-21T10:00:00Z") });
  assert.match(asked.messages[0].content, /Dagens datum: 2026-12-21[\s\S]*<regler>\n- Drop-in släpps/);
  assert.match(JSON.stringify(asked.system), /bestämt|visst datum/);
});
