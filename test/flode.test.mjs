/* Hela flödet: körningen, utkasten i tråden och omkörning. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { open } from "../lib/db.js";
import { ensureFolder, findFolder } from "../lib/imap.js";
import { importAll } from "../importera.mjs";
import { run, serviceFault, summary } from "../kor.mjs";
import { drafts, fakeAi, setup } from "./hjalp.mjs";

test("körningen: börjar från nu, skriver utkast i tråden och gör inget två gånger", async (t) => {
  const { env, client } = await setup(t);
  await importAll({ env, log: () => {} });

  // First run: nothing is drafted for the three mails already in the inbox.
  const ai = fakeAi({ atgard: "utkast", kategori: "byte av kurs", svar: "Hej Dan,\n\nDet går bra att byta i mån av plats. [[FRÅGA: finns det plats i Salsa 1?]]\n\nVänliga hälsningar\nExempelbolaget", skal: "Bygger på ett tidigare svar om kursbyte." });
  const log = [];
  let stats = await run({ env, ai, log: (l) => log.push(l) });
  assert.equal(stats.nya, 0);
  assert.equal(ai.calls.length, 0);
  assert.match(log[0], /Första körningen/);
  assert.equal((await drafts(client)).length, 0);

  // Three mails arrive: a question, a newsletter and an automatic reply.
  await client.append("INBOX", "From: Dan Fors <dan@example.com>\r\nTo: info@exempel.se\r\nSubject: Byta kurs?\r\nMessage-ID: <n1@example.com>\r\nDate: Tue, 24 Nov 2026 10:00:00 +0100\r\n\r\nHej, jag vill byta kurs till salsa. Går det?\r\n");
  await client.append("INBOX", "From: Butiken <nyheter@butik.se>\r\nTo: info@exempel.se\r\nSubject: Rea\r\nMessage-ID: <n2@butik.se>\r\nList-Unsubscribe: <mailto:av@butik.se>\r\n\r\nAllt ska bort\r\n");
  await client.append("INBOX", "From: Eva <eva@example.com>\r\nTo: info@exempel.se\r\nSubject: Autosvar\r\nMessage-ID: <n3@example.com>\r\nAuto-Submitted: auto-replied\r\n\r\nJag är på semester\r\n");

  stats = await run({ env, ai, log: (l) => log.push(l) });
  assert.deepEqual({ nya: stats.nya, utkast: stats.utkast, hoppade: stats.hoppade, fel: stats.fel }, { nya: 3, utkast: 1, hoppade: 2, fel: 0 });
  assert.deepEqual(stats.skal, { massutskick: 1, "automatiskt svar": 1 });
  assert.deepEqual(stats.kategorier, { "byte av kurs": 1 });

  // The model was asked once, with the earlier answer about changing course and the site as cached knowledge.
  assert.equal(ai.calls.length, 1);
  const [req] = ai.calls;
  assert.equal(req.model, "claude-sonnet-5-5");
  assert.equal(req.tool_choice, undefined, "nyare modeller tar inte emot ett tvingat verktyg");
  assert.equal(req.output_config.format.type, "json_schema");
  assert.deepEqual(req.output_config.format.schema.required, ["atgard", "kategori", "svar", "skal"]);
  assert.equal(req.fallbacks, "default");
  assert.match(req.messages[0].content, /Vi svarade:\nHej \[namn\],\n\nDet går bra att byta kurs/);
  assert.match(req.messages[0].content, /<mejl>\nFrån: Dan Fors\nÄmne: Byta kurs\?/);
  assert.match(req.system[1].text, /# Exempelbolaget/);
  assert.deepEqual(req.system[1].cache_control, { type: "ephemeral" });

  // The draft is in the drafts folder, in the thread, addressed to the customer, and not sent.
  const [d, ...rest] = await drafts(client);
  assert.equal(rest.length, 0);
  assert.ok(d.flags.has("\\Draft"));
  assert.equal(d.mail.svarPa, "n1@example.com");
  assert.equal(d.mail.till, "dan@example.com");
  assert.equal(d.mail.fran, "info@exempel.se");
  assert.equal(d.mail.amne, "Re: Byta kurs?");
  // The question is in a box at the top, and the text to the customer below it shows where the answer goes.
  assert.match(d.mail.text, /^==== INNAN DU SKICKAR: svara i texten nedan och ta bort hela rutan ====\n1\. finns det plats i Salsa 1\?\n==== SLUT PÅ RUTAN ====\n\nHej Dan,\n\nDet går bra att byta i mån av plats\. \[\[se fråga 1\]\]/);
  assert.match(d.raw, /> Hej, jag vill byta kurs till salsa/);

  // The archive has the new mails, and the draft is recorded for the comparison in step 3.
  const db = await open(env);
  t.after(() => db.close());
  assert.equal((await db.query("SELECT COUNT(*) AS n FROM mejl WHERE riktning = 'in'"))[0].n, 6);
  const [saved] = await db.query("SELECT * FROM utkast");
  assert.equal(saved.message_id, "n1@example.com");
  assert.equal(saved.atgard, "utkast");
  assert.equal(saved.modell, "claude-sonnet-5-5");
  assert.match(saved.text, /^Hej Dan/);
  assert.equal(JSON.parse(saved.kallor).length, 1);

  // Nothing printed gives away who wrote or what.
  const printed = `${log.join("\n")}\n${summary(stats)}`;
  for (const secret of ["dan@", "Dan Fors", "salsa", "butik"]) assert.ok(!printed.includes(secret), `loggen innehåller "${secret}"`);
  assert.match(summary(stats), /### Mejlagenten: 3 nya mejl, 1 utkast, 2 hoppade över, 0 fel/);

  // A second run with nothing new does nothing.
  stats = await run({ env, ai, log: () => {} });
  assert.equal(stats.nya, 0);
  assert.equal(ai.calls.length, 1);
  assert.equal((await drafts(client)).length, 1);
});

test("körningen: fel i ett mejl stoppar inte nästa, modellen kan avstå, och egen mapp skapas", async (t) => {
  const { env, client } = await setup(t);
  env.MEJL_UTKASTMAPP = "Agentutkast";
  env.MEJL_MAX = "2";
  await run({ env, ai: fakeAi({}), log: () => {} });

  await client.append("INBOX", "From: A <a@example.com>\r\nSubject: Ett\r\nMessage-ID: <e1@example.com>\r\n\r\nFörsta frågan om parkering\r\n");
  await client.append("INBOX", "From: B <b@example.com>\r\nSubject: Två\r\nMessage-ID: <e2@example.com>\r\n\r\nAndra frågan om parkering\r\n");
  await client.append("INBOX", "From: C <c@example.com>\r\nSubject: Tre\r\nMessage-ID: <e3@example.com>\r\n\r\nSälj era produkter med vår SEO\r\n");

  let n = 0;
  const ai = fakeAi((req) => {
    n++;
    if (n === 1) throw new Error("överbelastad");
    if (/SEO/.test(req.messages[0].content)) return { atgard: "hoppa_over", kategori: "säljmejl", svar: "", skal: "Oombett säljmejl." };
    return { atgard: "utkast", kategori: "parkering", svar: "Hej,\n\nDet finns parkeringshus i närheten.", skal: "Tidigare svar." };
  });
  const log = [];
  let stats = await run({ env, ai, log: (l) => log.push(l) });
  assert.deepEqual({ nya: stats.nya, utkast: stats.utkast, fel: stats.fel }, { nya: 2, utkast: 1, fel: 1 }, "högst MEJL_MAX per körning");
  assert.match(log[0], /^Mejl med UID \d+ gick inte att behandla: överbelastad$/);

  stats = await run({ env, ai, log: () => {} });
  assert.deepEqual({ nya: stats.nya, utkast: stats.utkast, hoppade: stats.hoppade }, { nya: 2, utkast: 1, hoppade: 1 }, "mejlet med felet provas igen");

  const made = await drafts(client, "INBOX.Agentutkast");
  assert.deepEqual(made.map((m) => m.mail.svarPa), ["e2@example.com", "e1@example.com"]);
  assert.equal((await drafts(client)).length, 0, "den vanliga utkastmappen är orörd");
  assert.equal(await ensureFolder(client, "Agentutkast"), "INBOX.Agentutkast");
  assert.equal(await findFolder(client, "\\Sent"), "INBOX.Sent");

  const db = await open(env);
  t.after(() => db.close());
  const rows = await db.query("SELECT message_id, atgard FROM utkast ORDER BY id");
  assert.deepEqual(rows.map((r) => ({ ...r })), [
    { message_id: "e2@example.com", atgard: "utkast" },
    { message_id: "e1@example.com", atgard: "utkast" },
    { message_id: "e3@example.com", atgard: "hoppa_over" },
  ]);
});

test("D1: frågor går som batch över REST, och fel blir begripliga", async () => {
  const sent = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    sent.push({ url, auth: init.headers.Authorization, body });
    if (body.sql?.includes("trasig")) return { ok: false, status: 400, json: async () => ({ success: false, errors: [{ message: "near trasig: syntax error" }] }) };
    return { ok: true, status: 200, json: async () => ({ success: true, result: [{ results: [{ varde: "41" }] }] }) };
  };
  const env = { MEJL_D1_DATABASE_ID: "db-1", CLOUDFLARE_ACCOUNT_ID: "acc-1", CLOUDFLARE_API_TOKEN: "hemlig" };
  const db = await open(env, { fetchImpl });
  assert.equal(db.namn, "d1");
  assert.equal(sent[0].url, "https://api.cloudflare.com/client/v4/accounts/acc-1/d1/database/db-1/query");
  assert.equal(sent[0].auth, "Bearer hemlig");
  assert.match(sent[0].body.sql, /CREATE TABLE IF NOT EXISTS mejl/);

  sent.length = 0;
  assert.deepEqual(await db.query("SELECT varde FROM lage WHERE nyckel = ?", ["inkorg:1"]), [{ varde: "41" }]);
  await db.batch([{ sql: "INSERT INTO lage VALUES (?, ?)", params: ["a", 7] }, { sql: "DELETE FROM lage WHERE nyckel = ?", params: [null] }]);
  assert.deepEqual(sent[0].body, { sql: "SELECT varde FROM lage WHERE nyckel = ?", params: ["inkorg:1"] });
  assert.deepEqual(sent[1].body, { batch: [{ sql: "INSERT INTO lage VALUES (?, ?)", params: ["a", "7"] }, { sql: "DELETE FROM lage WHERE nyckel = ?", params: [""] }] });
  await assert.rejects(db.query("trasig"), /^Error: D1: near trasig: syntax error$/);
  await assert.rejects(open({ MEJL_D1_DATABASE_ID: "x" }), /CLOUDFLARE_ACCOUNT_ID saknas/);
});

test("prov: de senaste mejlen i inkorgen får utkast direkt", async (t) => {
  const { env, client } = await setup(t);
  await importAll({ env, log: () => {} });
  env.MEJL_PROV_SENASTE = "2";
  const ai = fakeAi({ atgard: "utkast", kategori: "fråga", svar: "Hej,\n\nTack för frågan.", skal: "Prov." });
  const log = [];
  const stats = await run({ env, ai, log: (l) => log.push(l) });
  assert.equal(log[0], "Prov: de senaste 2 mejlen i inkorgen får utkast.");
  assert.deepEqual({ nya: stats.nya, utkast: stats.utkast }, { nya: 2, utkast: 2 });
  assert.deepEqual((await drafts(client)).map((d) => d.mail.svarPa).sort(), ["q2@example.com", "q3@example.com"]);
});

test("körningen: ett mejl i en tråd som är flaggad i inkorgen får inget utkast", async (t) => {
  const { env, client } = await setup(t);
  await run({ env, ai: fakeAi({}), log: () => {} });

  // The person who handles the mail flags a thread she handles herself.
  await client.append("INBOX", "From: Nation <nation@example.com>\r\nSubject: Samarbete\r\nMessage-ID: <f1@example.com>\r\n\r\nHej, ska vi ses om hösten?\r\n", ["\\Flagged"]);
  await run({ env, ai: fakeAi({ atgard: "hoppa_over", kategori: "x", svar: "", skal: "x" }), log: () => {} });

  // The answer in that thread, and an unrelated mail.
  await client.append("INBOX", "From: Nation <nation@example.com>\r\nSubject: Re: Samarbete\r\nMessage-ID: <f2@example.com>\r\nIn-Reply-To: <x9@exempel.se>\r\nReferences: <f1@example.com> <x9@exempel.se>\r\n\r\nTisdag passar bra.\r\n");
  await client.append("INBOX", "From: Kund <kund@example.com>\r\nSubject: Kurs\r\nMessage-ID: <f3@example.com>\r\n\r\nNär börjar salsan?\r\n");
  const ai = fakeAi({ atgard: "utkast", kategori: "kursstart", svar: "Hej :)\n\nSnart!", skal: "Kurslistan." });
  const stats = await run({ env, ai, log: () => {} });
  assert.deepEqual({ nya: stats.nya, utkast: stats.utkast, hoppade: stats.hoppade }, { nya: 2, utkast: 1, hoppade: 1 });
  assert.deepEqual(stats.skal, { "flaggad tråd": 1 });
  assert.equal(ai.calls.length, 1, "modellen frågas inte om den flaggade tråden");
});

test("testutkast: ett i varje utkastmapp, och loggen säger vilken agenten använder", async (t) => {
  const { env, client } = await setup(t);
  await client.mailboxCreate("INBOX.Utkast");
  const { testDrafts } = await import("../testutkast.mjs");
  const log = [];
  const out = await testDrafts({ env, log: (l) => log.push(l) });
  assert.deepEqual(out.map((o) => o.mapp).sort(), ["INBOX.Drafts", "INBOX.Utkast"]);
  assert.equal(out.find((o) => o.anvands).mapp, "INBOX.Drafts");
  assert.ok(log.some((l) => /INBOX\.Drafts \(serverns utkastmapp\) \(agenten lägger utkasten här\)$/.test(l)));
  const [d] = await drafts(client, "INBOX.Utkast");
  assert.match(d.mail.amne, /^Test \d från mejlagenten: mappen INBOX\.Utkast$/);
  assert.match(d.mail.text, /Det ligger i mappen INBOX\.Utkast\./);
  assert.ok(d.flags.has("\\Draft"));
});

test("sortering, tråd, bilagor, maskning och förbrukning", async (t) => {
  const { env, client } = await setup(t);
  (await import("../lib/claude.js")).takeUsage();
  env.MEJL_SORTERA_MODELL = "claude-haiku-5-5";
  await importAll({ env, log: () => {} });
  await run({ env, ai: fakeAi({}), log: () => {} });

  // A newsletter-like mail the small model sorts out, and a reply in an earlier thread with a screenshot.
  await client.append("INBOX", "From: Butik <info@butik.se>\r\nSubject: Kvitto\r\nMessage-ID: <k1@butik.se>\r\n\r\nTack för ditt köp. Ordernummer 991.\r\n");
  const png = Buffer.alloc(20000, 1).toString("base64").replace(/.{76}/g, "$&\r\n");
  await client.append("INBOX", [
    "From: Anna Berg <anna@example.com>", "Subject: Re: Byta kurs", "Message-ID: <q1b@example.com>", "In-Reply-To: <s1@exempel.se>", "References: <q1@example.com> <s1@exempel.se>",
    'Content-Type: multipart/mixed; boundary="B"', "", "--B", "Content-Type: text/plain; charset=utf-8", "",
    "Tack! Här är en bild på felet. Ring mig på 070-123 45 67, personnummer 850312-1234.", "--B",
    'Content-Type: image/png; name="fel.png"', 'Content-Disposition: attachment; filename="fel.png"', "Content-Transfer-Encoding: base64", "", png, "--B--", "",
  ].join("\r\n"));

  const calls = [];
  const ai = {
    beta: { messages: { async create(req) {
      calls.push(req);
      const sorting = req.output_config.format.schema.properties.svar_behovs;
      const text = sorting
        ? JSON.stringify(/Kvitto/.test(JSON.stringify(req.messages)) ? { svar_behovs: false, kategori: "kvitto", skal: "Ett kvitto." } : { svar_behovs: true, kategori: "byte", skal: "Fråga." })
        : JSON.stringify({ atgard: "utkast", kategori: "byte av kurs", svar: "Hej Anna :)\n\nJag kollar på bilden.", skal: "Tråden." });
      return { model: req.model, stop_reason: "end_turn", usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 5 }, content: [{ type: "text", text }] };
    } } },
  };
  const stats = await run({ env, ai, log: () => {} });
  assert.deepEqual({ nya: stats.nya, utkast: stats.utkast, hoppade: stats.hoppade }, { nya: 2, utkast: 1, hoppade: 1 });
  assert.deepEqual(stats.skal, { "sorteringen: inget svar väntas": 1 });

  // Two sorting calls with Haiku (no fallbacks), one draft with the big model.
  const sorts = calls.filter((c) => c.output_config.format.schema.properties.svar_behovs);
  const draft = calls.find((c) => !c.output_config.format.schema.properties.svar_behovs);
  assert.equal(sorts.length, 2);
  assert.equal(sorts[0].model, "claude-haiku-5-5");
  assert.equal(sorts[0].fallbacks, undefined);
  assert.equal(draft.fallbacks, "default");

  // The draft sees the thread from the archive, the screenshot, and no phone or personnummer.
  const blocks = draft.messages[0].content;
  assert.equal(blocks[0].type, "image");
  assert.equal(blocks[0].source.media_type, "image/png");
  const text = blocks.at(-1).text;
  assert.match(text, /Tidigare mejl i samma ärende, äldst först:\n\n<kunden_skrev>\n[\s\S]*Kan jag byta från balett till salsa[\s\S]*<vi_skrev>\n[\s\S]*Det går bra att byta kurs/);
  assert.match(text, /Bilagor \(bifogade nedan\): fel\.png/);
  assert.match(text, /Ring mig på \[telefon\], personnummer \[personnummer\]\./);
  assert.doesNotMatch(text, /070-123|850312/);

  // Usage per model is counted and saved for the report.
  assert.deepEqual(Object.keys(stats.forbrukning).sort(), ["claude-haiku-5-5", "claude-sonnet-5-5"]);
  assert.equal(stats.forbrukning["claude-haiku-5-5"].anrop, 2);
  const db = await open(env);
  t.after(() => db.close());
  const rows = await db.query("SELECT modell, anrop, in_tok FROM forbrukning ORDER BY modell");
  assert.deepEqual(rows.map((r) => [r.modell, r.anrop, r.in_tok]), [["claude-haiku-5-5", 2, 200], ["claude-sonnet-5-5", 1, 100]]);
  assert.match(summary(stats), /Anrop till AI-tjänsten:\n- claude-haiku-5-5: 2\n- claude-sonnet-5-5: 1/);
});

test("körningen: ett mejl provas högst tre gånger, och ett stopp i AI-tjänsten hoppar inte över något", async (t) => {
  const { env, client } = await setup(t);
  const quiet = () => {};
  await run({ env, ai: fakeAi({}), log: quiet });
  await client.append("INBOX", "From: A <a@example.com>\r\nSubject: Ett\r\nMessage-ID: <t1@example.com>\r\n\r\nFråga om parkering\r\n");

  // The key is wrong: the run stops, nothing is counted against the mail, and it is still next.
  const stopped = fakeAi(() => { throw Object.assign(new Error("invalid x-api-key"), { status: 401 }); });
  for (let i = 0; i < 4; i++) await assert.rejects(run({ env, ai: stopped, log: quiet }), /Inget mejl har hoppats över/);

  // The mail itself cannot be handled: three tries, then it is left.
  const broken = fakeAi(() => { throw new Error("trasigt svar"); });
  const seen = [];
  for (let i = 0; i < 4; i++) { const s = await run({ env, ai: broken, log: quiet }); seen.push([s.nya, s.fel, s.uppgivna]); }
  assert.deepEqual(seen, [[1, 1, 0], [1, 1, 0], [1, 1, 1], [0, 0, 0]]);
});

test("körningen: ett känsligt mejl får utkast men sparas inte i arkivet", async (t) => {
  const { env, client } = await setup(t);
  env.MEJL_SORTERA_MODELL = "claude-haiku-5-5";
  await run({ env, ai: fakeAi({}), log: () => {} });
  await client.append("INBOX", "From: A <a@example.com>\r\nSubject: Min lön\r\nMessage-ID: <k1@example.com>\r\n\r\nJag undrar om lönen för november.\r\n");
  const ai = fakeAi((req) => (req.output_config.format.schema.properties.svar_behovs ? { svar_behovs: true, kategori: "lön", skal: "x", kansligt: true } : { atgard: "utkast", kategori: "lön", svar: "Hej! Vi återkommer.", skal: "x" }));
  assert.equal((await run({ env, ai, log: () => {} })).utkast, 1);
  await client.append("INBOX.Sent", "From: info@exempel.se\r\nTo: a@example.com\r\nSubject: Re: Min lön\r\nMessage-ID: <k2@exempel.se>\r\nIn-Reply-To: <k1@example.com>\r\n\r\nLönen kommer den 25.\r\n");
  await run({ env, ai, log: () => {} });
  const db = await open(env);
  t.after(() => db.close());
  assert.equal((await db.query("SELECT COUNT(*) AS n FROM mejl WHERE message_id IN ('k1@example.com', 'k2@exempel.se')"))[0].n, 0);
  assert.equal((await db.query("SELECT text FROM utkast WHERE message_id = 'k1@example.com'"))[0].text, "");
});

const plain = (id, from, subject, body, extra = "") => `From: ${from}\r\nTo: info@exempel.se\r\nSubject: ${subject}\r\nMessage-ID: <${id}>\r\n${extra}\r\n${body}\r\n`;
const DRAFT = { atgard: "utkast", kategori: "x", svar: "Hej! Ja.", skal: "x" };

test("körningen: går databasen eller utkastmappen sönder blir det aldrig två utkast", async (t) => {
  const { env, client } = await setup(t);
  const quiet = () => {};
  await run({ env, ai: fakeAi({}), log: quiet });
  await client.append("INBOX", plain("d1@example.com", "A <a@example.com>", "Ett", "Fråga om parkering"));
  await run({ env, ai: fakeAi(() => { throw new Error("trasigt svar"); }), log: quiet });
  const db = await open(env);
  t.after(() => db.close());
  await db.query("CREATE TRIGGER trasig BEFORE INSERT ON utkast WHEN NEW.atgard = 'paborjat' BEGIN SELECT RAISE(ABORT, 'full'); END");
  await run({ env, ai: fakeAi(DRAFT), log: quiet });
  assert.equal((await drafts(client)).length, 0, "utkastet läggs först när det är sparat");
  await db.query("DROP TRIGGER trasig");
  // The mailbox refuses the draft: the mail is tried again.
  const { connect } = await import("../lib/imap.js");
  const refuses = (e) => { const c = connect(e); c.append = async () => { throw new Error("nej"); }; return c; };
  env.MEJL_UTKASTMAPP = "INBOX.Drafts";
  await client.append("INBOX", plain("d2@example.com", "B <b@example.com>", "Två", "Fråga om salsa"));
  await run({ env, ai: fakeAi(DRAFT), log: quiet, connectTo: refuses });
  assert.equal((await db.query("SELECT COUNT(*) AS n FROM utkast WHERE atgard = 'utkast'"))[0].n, 0);
  for (let i = 0; i < 3; i++) await run({ env, ai: fakeAi(DRAFT), log: quiet });
  assert.deepEqual((await drafts(client)).map((d) => d.mail.svarPa), ["d2@example.com"]);
});

test("felen från AI-tjänsten: konto stannar alltid, för mycket på en gång bara ett tag", () => {
  const e = (status, message = "x") => serviceFault(Object.assign(new Error(message), { status }));
  assert.equal(e(429, "Request too large on tokens per min. Add a payment method at /account/billing"), "avbrott");
  assert.equal(e(429, "You exceeded your current quota, please check your plan and billing details."), "konto");
  assert.equal(e(400, "You have reached your specified API usage limits."), "konto");
  assert.equal(e(401), "konto");
  assert.equal(e(529), "avbrott");
  assert.equal(e(400, "prompt is too long"), "");
});

test("körningen: ett känsligt mejl som redan är besvarat, eller provas igen, sparas inte heller", async (t) => {
  const { env, client } = await setup(t);
  env.MEJL_SORTERA_MODELL = "claude-haiku-5-5";
  const quiet = () => {};
  await run({ env, ai: fakeAi({}), log: quiet });
  const sorted = { svar_behovs: true, kategori: "lön", skal: "x", kansligt: true };
  const sorting = (req) => req.output_config.format.schema.properties.svar_behovs;
  // Answered before the agent saw it.
  await client.append("INBOX", plain("k1@example.com", "A <a@example.com>", "Lön", "Min lön är fel"));
  await client.append("INBOX.Sent", "From: info@exempel.se\r\nTo: a@example.com\r\nSubject: Re: Lön\r\nMessage-ID: <k2@exempel.se>\r\nIn-Reply-To: <k1@example.com>\r\n\r\nLönen rättas.\r\n");
  const ai = fakeAi((req) => (sorting(req) ? sorted : DRAFT));
  assert.deepEqual((await run({ env, ai, log: quiet })).skal, { "redan besvarat": 1 });
  // Found sensitive, then the service fails; at the next try neither the sorting nor the mark is lost.
  await client.append("INBOX", plain("k3@example.com", "B <b@example.com>", "Lön", "Min lön saknas"));
  await run({ env, ai: fakeAi((req) => { if (sorting(req)) return sorted; throw new Error("trasigt"); }), log: quiet });
  await run({ env, ai: fakeAi((req) => { if (sorting(req)) throw new Error("trasigt"); return DRAFT; }), log: quiet });
  const db = await open(env);
  t.after(() => db.close());
  assert.equal((await db.query("SELECT COUNT(*) AS n FROM mejl WHERE message_id LIKE 'k%'"))[0].n, 0);
  assert.equal((await db.query("SELECT text FROM utkast WHERE message_id = 'k3@example.com'"))[0].text, "");
});

test("körningen: ett vidarebefordrat mejl är inte besvarat", async (t) => {
  const { env, client } = await setup(t);
  await run({ env, ai: fakeAi({}), log: () => {} });
  await client.append("INBOX", plain("v1@example.com", "A <a@example.com>", "Fråga", "Har ni salsa på tisdagar?"));
  await client.append("INBOX.Sent", "From: info@exempel.se\r\nTo: kollega@exempel.se\r\nSubject: Fwd: Fråga\r\nMessage-ID: <v2@exempel.se>\r\nReferences: <v1@example.com>\r\n\r\nKan du ta den?\r\n");
  assert.equal((await run({ env, ai: fakeAi(DRAFT), log: () => {} })).utkast, 1);
});

test("körningen: stoppas den mellan att utkastet sparas och läggs blir det ändå ett, och bara ett", async (t) => {
  const { env, client } = await setup(t);
  const quiet = () => {};
  await run({ env, ai: fakeAi({}), log: quiet });
  await client.append("INBOX", plain("p1@example.com", "A <a@example.com>", "Ett", "Fråga om parkering"));
  await run({ env, ai: fakeAi(DRAFT), log: quiet });
  const db = await open(env);
  t.after(() => db.close());
  const back = async () => {
    await db.query("UPDATE utkast SET atgard = 'paborjat'");
    await db.query("UPDATE lage SET varde = varde - 1 WHERE nyckel LIKE 'inkorg:%'");
  };
  // Stopped after the draft was placed: it is found, and nothing is written.
  await back();
  const ai = fakeAi(DRAFT);
  assert.equal((await run({ env, ai, log: quiet })).utkast, 1);
  assert.equal(ai.calls.length, 0);
  assert.equal((await drafts(client)).length, 1);
  assert.equal((await db.query("SELECT atgard FROM utkast"))[0].atgard, "utkast");
  // Stopped before: it is written.
  const lock = await client.getMailboxLock("INBOX.Drafts");
  await client.messageDelete("1:*");
  lock.release();
  await back();
  await run({ env, ai, log: quiet });
  assert.equal((await drafts(client)).length, 1);
});

test("körningen: flera för stora mejl, eller ett otolkbart rapportsvar, håller inte upp inkorgen", async (t) => {
  const { env, client } = await setup(t);
  const quiet = () => {};
  await run({ env, ai: fakeAi({}), log: quiet });
  for (const id of ["stor1", "stor2", "liten"]) await client.append("INBOX", plain(`${id}@example.com`, "A <a@example.com>", id, `Fråga ${id}`));
  const ai = fakeAi((req) => { if (/Fråga stor/.test(JSON.stringify(req.messages))) throw Object.assign(new Error("too large"), { status: 429 }); return DRAFT; });
  let n = 0;
  while (!(await drafts(client)).length && n < 30) { n++; await run({ env, ai, log: quiet }).catch(() => {}); }
  assert.ok(n <= 11, `${n} körningar`);

  const db = await open(env);
  t.after(() => db.close());
  await db.query("INSERT INTO lage (nyckel, varde) VALUES ('rapport:r1@exempel.se', ?)", [JSON.stringify({ vecka: "2026-41", forslag: ["Regel"] })]);
  await client.append("INBOX.Sent", "From: info@exempel.se\r\nTo: info@exempel.se\r\nSubject: Re: Rapport\r\nMessage-ID: <r2@exempel.se>\r\nIn-Reply-To: <r1@exempel.se>\r\n\r\nJa till 1\r\n");
  await client.append("INBOX", plain("efter@example.com", "A <a@example.com>", "efter", "Fråga efter"));
  let asked = 0;
  const avbojer = fakeAi((req) => { if (!req.output_config.format.schema.properties.atgard) { asked++; throw new Error("Modellen avböjde"); } return DRAFT; });
  for (let i = 0; i < 5; i++) await run({ env, ai: avbojer, log: quiet }).catch(() => {});
  assert.ok((await drafts(client)).some((d) => d.mail.svarPa === "efter@example.com"));
  assert.equal(asked, 3);
});

test("körningen: ett avbrott när ett besvarat mejl sorteras stannar körningen, så att det sorteras sedan", async (t) => {
  const { env, client } = await setup(t);
  env.MEJL_SORTERA_MODELL = "claude-haiku-5-5";
  await run({ env, ai: fakeAi({}), log: () => {} });
  await client.append("INBOX", plain("a1@example.com", "A <a@example.com>", "Lön", "Min lön är fel"));
  await client.append("INBOX.Sent", "From: info@exempel.se\r\nTo: a@example.com\r\nSubject: Re: Lön\r\nMessage-ID: <a2@exempel.se>\r\nIn-Reply-To: <a1@example.com>\r\n\r\nLönen rättas.\r\n");
  await assert.rejects(run({ env, ai: fakeAi(() => { throw Object.assign(new Error("nere"), { status: 529 }); }), log: () => {} }), /Inget mejl har hoppats över/);
  await run({ env, ai: fakeAi({ svar_behovs: true, kategori: "lön", skal: "x", kansligt: true }), log: () => {} });
  const db = await open(env);
  t.after(() => db.close());
  assert.equal((await db.query("SELECT COUNT(*) AS n FROM mejl WHERE message_id LIKE 'a%@ex%'"))[0].n, 0);
});
