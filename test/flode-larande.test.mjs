/* Lärandet och veckorapporten, från skickat svar till ny regel. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { open, similarAnswered } from "../lib/db.js";
import { parseMail } from "../lib/text.js";
import { importAll } from "../importera.mjs";
import { run, summary } from "../kor.mjs";
import { fakeAi, kind, setup } from "./hjalp.mjs";

test("lärandet: skickade svar läses in och jämförs med utkasten", async (t) => {
  const { env, client } = await setup(t);
  await importAll({ env, log: () => {} });
  await run({ env, ai: fakeAi({}), log: () => {} });

  await client.append("INBOX", "From: Gus <gus@example.com>\r\nSubject: Parkering\r\nMessage-ID: <l1@example.com>\r\n\r\nFinns det parkering?\r\n");
  await client.append("INBOX", "From: Hel <hel@example.com>\r\nSubject: Pengar tillbaka\r\nMessage-ID: <l2@example.com>\r\n\r\nKan jag få pengarna tillbaka för kursen?\r\n");
  await client.append("INBOX", "From: Ida <ida@example.com>\r\nSubject: Tack\r\nMessage-ID: <l3@example.com>\r\n\r\nTack för senast, men när börjar vårterminen?\r\n");

  const DRAFT_1 = "Hej Gus,\n\nDet finns ett parkeringshus i närheten av studion.\n\nVänliga hälsningar\nExempelbolaget";
  const ai = fakeAi((req) => {
    if (kind(req) === "lardom") return { typ: "regel", lardom: "Återbetalning ges bara före kursstart.", regelforslag: "Återbetalning ges bara före kursstart." };
    if (kind(req) === "fragor") return { svar: [{ fraga: 1, regel: "Avbokning före kursstart ger full ersättning.", allmant: true }] };
    const c = req.messages[0].content;
    if (/Tack för senast/.test(c)) return { atgard: "hoppa_over", kategori: "tack", svar: "", skal: "Ett tack." };
    if (/Pengar tillbaka/.test(c)) return { atgard: "utkast", kategori: "återbetalning", svar: "Hej Hel,\n\n[[FRÅGA: gäller återbetalning?]]\n\nVänliga hälsningar", skal: "Okänd regel." };
    return { atgard: "utkast", kategori: "parkering", svar: DRAFT_1, skal: "Tidigare svar." };
  });
  let stats = await run({ env, ai, log: () => {} });
  assert.deepEqual({ utkast: stats.utkast, hoppade: stats.hoppade, skickade: stats.skickade }, { utkast: 2, hoppade: 1, skickade: 0 });

  // The office answers all three: the first draft almost as it was, the second rewritten, and the skipped one.
  const sent = (to, id, replyTo, body) => client.append("INBOX.Sent", `From: info@exempel.se\r\nTo: ${to}\r\nSubject: Re\r\nMessage-ID: <${id}>\r\nIn-Reply-To: <${replyTo}>\r\nDate: Tue, 24 Nov 2026 15:00:00 +0100\r\n\r\n${body}\r\n`);
  await sent("gus@example.com", "u1@exempel.se", "l1@example.com", `${DRAFT_1.replace("ett parkeringshus", "parkeringshus")}\r\n\r\nDen 24 nov. 2026 skrev Gus:\r\n> Finns det parkering?`);
  await sent("hel@example.com", "u2@exempel.se", "l2@example.com", "Hej Hel,\r\n\r\nPengarna betalas tillbaka om du avbokar innan kursen startat. Efter start går det inte.\r\n\r\nHälsningar\r\nKontoret");
  await sent("ida@example.com", "u3@exempel.se", "l3@example.com", "Hej Ida! Vårterminen börjar i januari.");

  const log = [];
  const before = ai.calls.length;
  stats = await run({ env, ai, log: (l) => log.push(l) });
  assert.equal(stats.skickade, 3);
  assert.equal(stats.jamforda, 3);
  assert.deepEqual(stats.grader, { "skickat nästan som det var": 1, omskrivet: 1, "missat svar": 1 });
  assert.equal(ai.calls.length - before, 3, "modellen frågas bara när svaret ändrats, och om svaren på utkastets frågor");
  const asked = ai.calls.slice(before).map((r) => r.messages[0].content);
  // First the answers to the draft's question, then the lesson.
  assert.match(asked[0], /<fragor>\n1\. gäller återbetalning\?\n<\/fragor>/);
  assert.match(asked[0], /<utkast>\nHej Hel,\n\n\nVänliga|<utkast>\nHej Hel,/);
  assert.doesNotMatch(asked[0], /INNAN DU SKICKAR/, "rutan är inte en del av svaret till kunden");
  assert.match(asked[1], /<utkast>\nHej Hel,/);
  assert.match(asked[1], /<skickat>\nHej Hel,\n\nPengarna betalas tillbaka/);
  assert.doesNotMatch(asked[1], /skrev Gus/);

  // The general answer is kept in regler.md, under its own heading, and the next draft reads it.
  assert.deepEqual(stats.nyaSvar, ["Avbokning före kursstart ger full ersättning."]);
  const regler = await readFile(env.MEJL_REGLER, "utf8");
  assert.match(regler, /## Svar på agentens frågor\n\n.+\n\n- Avbokning före kursstart ger full ersättning\.\n$/);
  assert.match(summary(stats), /Sparade svar på agentens frågor: 1$/);

  const db = await open(env);
  t.after(() => db.close());
  const rows = (await db.query("SELECT message_id, skickat_id, grad, typ, lardom, likhet FROM larande ORDER BY message_id")).map((r) => ({ ...r }));
  assert.deepEqual(rows.map((r) => [r.message_id, r.skickat_id, r.grad, r.typ]), [
    ["l1@example.com", "u1@exempel.se", "skickat nästan som det var", "inget"],
    ["l2@example.com", "u2@exempel.se", "omskrivet", "regel"],
    ["l3@example.com", "u3@exempel.se", "missat svar", "regel"],
  ]);
  assert.ok(rows[0].likhet >= 0.9);
  assert.equal(rows[1].lardom, "Återbetalning ges bara före kursstart.");

  // The new answer is now in the archive, so the next question about refunds finds it.
  const [hit] = await similarAnswered(db, '"pengarna" OR "tillbaka"');
  assert.equal(hit.amne, "Pengar tillbaka");
  assert.match(hit.svar, /avbokar innan kursen startat/);

  const printed = `${log.join("\n")}\n${summary(stats)}`;
  assert.match(summary(stats), /Lärande: 3 skickade svar lästa, 3 jämförda med utkastet/);
  for (const secret of ["Gus", "Hel", "pengar", "Återbetalning"]) assert.ok(!printed.includes(secret), `loggen innehåller "${secret}"`);

  // Nothing new: nothing read, nothing compared twice.
  stats = await run({ env, ai, log: () => {} });
  assert.deepEqual({ skickade: stats.skickade, jamforda: stats.jamforda }, { skickade: 0, jamforda: 0 });
  assert.equal(ai.calls.length - before, 3);
});

test("veckorapporten: siffror, lärdomar och förslag hamnar som ett mejl i inkorgen, och får inget utkast", async (t) => {
  const { env, client } = await setup(t);
  env.MEJL_FRAN = "Exempelbolaget <info@exempel.se>";
  env.MEJL_IMAP_USER = "info@exempel.se";
  env.MEJL_RAPPORT_SVAR = "agare@example.com";
  const { report } = await import("../rapport.mjs");
  const { saveDraft } = await import("../lib/db.js");
  const { saveLesson } = await import("../lib/larande.js");
  // kor needs the same login as the test server, so it gets its own copy of env.
  const korEnv = { ...env, MEJL_IMAP_USER: "testuser" };
  await run({ env: korEnv, ai: fakeAi({}), log: () => {} });

  const db = await open(env);
  for (const [id, atgard, kategori] of [["r1", "utkast", "friskvård"], ["r2", "utkast", "friskvård"], ["r3", "utkast", "byte av kurs"], ["r4", "hoppa_over", "reklam"]]) {
    await saveDraft(db, { messageId: `${id}@example.com`, atgard, kategori, modell: "m", text: "", skal: "" });
  }
  await saveLesson(db, { messageId: "r1@example.com", skickatId: "s1", kategori: "friskvård", likhet: 0.95, grad: "skickat nästan som det var", typ: "inget", lardom: "", regelforslag: "", modell: "" });
  await saveLesson(db, { messageId: "r3@example.com", skickatId: "s3", kategori: "byte av kurs", likhet: 0.3, grad: "omskrivet", typ: "regel", lardom: "Byte ska bekräftas med vilken grupp kunden flyttas till.", regelforslag: "Skriv alltid vilken grupp kunden flyttas till.", modell: "m" });
  await db.close();

  const ai = fakeAi({ sammanfattning: "Friskvårdssvaren skickades nästan som de var. Byten skrevs om.", forslag: [{ regel: "Skriv alltid vilken grupp kunden flyttas till vid byte.", varfor: "Ett byte skrevs om för att gruppen saknades.", antal: 1 }] });
  const log = [];
  const out = await report({ env: { ...env, MEJL_IMAP_USER: "testuser" }, ai, now: new Date("2026-11-30T06:23:00Z"), log: (l) => log.push(l) });
  assert.equal(out.vecka, 49);
  assert.equal(log[0], "Veckorapport vecka 49: 3 utkast, 1 lärdomar, 1 förslag på regler");
  assert.match(ai.calls[0].messages[0].content, /<regler>\n[\s\S]*Hälsa med Hej[\s\S]*<lardomar>\n1\. \[regel, byte av kurs\] Byte ska bekräftas/);

  // The report is in the inbox, unread, from the agent, with replies going to the chosen address.
  const lock = await client.getMailboxLock("INBOX");
  let mail;
  try {
    await client.noop();
    const last = await client.fetchOne("*", { source: true, flags: true });
    assert.ok(!last.flags.has("\\Seen"));
    mail = await parseMail(last.source, { mapp: "INBOX", uid: last.uid, riktning: "in" });
  } finally {
    lock.release();
  }
  assert.equal(mail.amne, "Mejlagenten: veckorapport vecka 49");
  assert.equal(mail.svaraTill, "agare@example.com");
  for (const line of ["- Utkast: 3", "- Hoppade över (reklam, autosvar, sådant reglerna undantar): 1", "- Skickat nästan som det var: 1", "- Omskrivet: 1", "- friskvård: 2", "1. Skriv alltid vilken grupp kunden flyttas till vid byte.", "   Varför: Ett byte skrevs om för att gruppen saknades. (1 gång)"]) {
    assert.ok(mail.text.includes(line), `saknar: ${line}`);
  }
  assert.ok(!log.join("\n").includes("@"));

  // The next run does not draft a reply to the report.
  const stats = await run({ env: korEnv, ai: fakeAi({ atgard: "utkast", kategori: "x", svar: "Hej", skal: "x" }), log: () => {} });
  assert.deepEqual({ nya: stats.nya, utkast: stats.utkast, skal: stats.skal }, { nya: 1, utkast: 0, skal: { "automatiskt svar": 1 } });
  const db2 = await open(env);
  t.after(() => db2.close());
  assert.equal((await db2.query("SELECT COUNT(*) AS n FROM mejl WHERE amne LIKE 'Mejlagenten:%'"))[0].n, 0, "rapporten arkiveras inte");
});

test("svar på veckorapporten: valda förslag blir regler, en gång, och syns i nästa rapport", async (t) => {
  const { env, client } = await setup(t);
  const { report } = await import("../rapport.mjs");
  const { saveLesson } = await import("../lib/larande.js");
  const { readFile, writeFile } = await import("node:fs/promises");
  env.MEJL_REGLER = path.join(path.dirname(env.MEJL_DB), "regler.md");
  await writeFile(env.MEJL_REGLER, "## Ton\n\n- Hälsa med Hej :)\n");
  await run({ env, ai: fakeAi({}), log: () => {} });

  const db = await open(env);
  await saveLesson(db, { messageId: "x@example.com", skickatId: "s", kategori: "byte", likhet: 0.2, grad: "omskrivet", typ: "regel", lardom: "Skriv vilken grupp.", regelforslag: "", modell: "m" });
  await db.close();
  const forslag = [
    { regel: "Skriv alltid vilken grupp kunden flyttas till vid byte.", varfor: "x", antal: 2 },
    { regel: "Svara alltid inom en dag.", varfor: "y", antal: 1 },
  ];
  const { messageId } = await report({ env, ai: fakeAi({ sammanfattning: "S", forslag }), now: new Date("2026-11-30T06:23:00Z"), log: () => {} });

  // The person who handles the mail answers from the mailbox: the reply is in the sent folder.
  await client.append("INBOX.Sent", `From: info@exempel.se\r\nTo: info@exempel.se\r\nSubject: Re: Mejlagenten: veckorapport vecka 49\r\nMessage-ID: <svar1@exempel.se>\r\nIn-Reply-To: <${messageId}>\r\n\r\nNummer 1 men inte 2. Lägg också till att vi har stängt under jullovet.\r\n\r\nDen 30 nov. 2026 kl. 07:23 skrev Exempelbolaget <info@exempel.se>:\r\n> 1. Skriv alltid vilken grupp\r\n`);
  const asked = [];
  const ai = fakeAi((req) => {
    asked.push(req.messages[0].content);
    return { regler: ["Skriv alltid vilken grupp kunden flyttas till vid byte.", "Vi har stängt under jullovet."], skal: "Valde 1 och en egen regel." };
  });
  let stats = await run({ env, ai, log: () => {} });
  assert.deepEqual(stats.nyaRegler, ["Skriv alltid vilken grupp kunden flyttas till vid byte.", "Vi har stängt under jullovet."]);
  assert.match(asked[0], /<forslag>\n1\. Skriv alltid vilken grupp kunden flyttas till vid byte\.\n2\. Svara alltid inom en dag\.\n<\/forslag>/);
  assert.match(asked[0], /<svar>\nNummer 1 men inte 2\. Lägg också till att vi har stängt under jullovet\.\n<\/svar>/, "bara svaret, inte det citerade");
  const rules = await readFile(env.MEJL_REGLER, "utf8");
  assert.match(rules, /^## Ton\n\n- Hälsa med Hej :\)\n\n## Från veckorapporterna\n/);
  assert.match(rules, /<!-- vecka 49 -->\n- Skriv alltid vilken grupp kunden flyttas till vid byte\.\n- Vi har stängt under jullovet\.\n$/);
  assert.match(summary(stats), /Nya regler från svar på veckorapporten: 2$/);

  // The reply is not an answer to a customer: it is not in the archive.
  const db2 = await open(env);
  t.after(() => db2.close());
  assert.equal((await db2.query("SELECT COUNT(*) AS n FROM mejl WHERE message_id IN ('svar1@exempel.se', ?)", [messageId]))[0].n, 0);

  // The same reply is never read twice, and the next report lists the new rules.
  stats = await run({ env, ai, log: () => {} });
  assert.deepEqual(stats.nyaRegler, []);
  assert.equal(asked.length, 1);
  const next = await report({ env, ai: fakeAi({ sammanfattning: "", forslag: [] }), now: new Date("2026-12-07T06:23:00Z"), log: () => {} });
  assert.match(next.text, /NYA REGLER SEDAN FÖRRA RAPPORTEN\n- Skriv alltid vilken grupp kunden flyttas till vid byte\.\n- Vi har stängt under jullovet\./);
  const third = await report({ env, ai: fakeAi({ sammanfattning: "", forslag: [] }), now: new Date("2026-12-14T06:23:00Z"), log: () => {} });
  assert.doesNotMatch(third.text, /NYA REGLER/, "varje ny regel nämns en gång");
});
