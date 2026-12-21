import { test } from "node:test";
import assert from "node:assert/strict";
import { belowQuote, ftsQuery, htmlToText, parseMail, quotedText, skipReason, stripQuoted } from "../lib/text.js";
import { knowledge } from "../lib/kunskap.js";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { composeReply, userPrompt } from "../lib/utkast.js";

const mail = (headers, body = "Hej, kan jag byta kurs?") => `${headers.join("\r\n")}\r\n\r\n${body}`;

test("citerade svar tas bort, i Apple Mail, Gmail och Outlook", () => {
  assert.equal(stripQuoted("Tack!\n\nDen 16 okt. 2026 kl. 10:00 skrev Exempel <info@exempel.se>:\n> Hej\n> gammalt"), "Tack!");
  assert.equal(stripQuoted("Thanks\n\nOn Mon, 16 Oct 2026 at 10:00, Exempel <info@exempel.se> wrote:\n> Hi"), "Thanks");
  assert.equal(stripQuoted("Okej.\n\nFrån: Exempel <info@exempel.se>\nSkickat: den 16 oktober 2026 10:00\nTill: Kim\n\nHej"), "Okej.");
  assert.equal(stripQuoted("Från: början vill jag säga tack.\nHälsningar Kim"), "Från: början vill jag säga tack.\nHälsningar Kim");
});

test("ett mejl blir en rad i arkivet", async () => {
  const m = await parseMail(
    mail(["From: Kim Ek <Kim@Example.com>", "To: info@exempel.se", "Subject: =?utf-8?Q?Byta_kurs_p=C3=A5_torsdag?=", "Message-ID: <a1@example.com>", "In-Reply-To: <z9@exempel.se>", "References: <y8@exempel.se> <z9@exempel.se>", "Date: Tue, 24 Nov 2026 10:00:00 +0100"]),
    { mapp: "INBOX", uid: 7, riktning: "in" },
  );
  assert.equal(m.messageId, "a1@example.com");
  assert.equal(m.svarPa, "z9@exempel.se");
  assert.deepEqual(m.references, ["y8@exempel.se", "z9@exempel.se"]);
  assert.equal(m.fran, "kim@example.com");
  assert.equal(m.svaraTill, "kim@example.com");
  assert.equal(m.amne, "Byta kurs på torsdag");
  assert.equal(m.datum, "2026-11-24T09:00:00.000Z");
  assert.equal(m.text, "Hej, kan jag byta kurs?");
});

test("mejl utan Message-ID får ett eget, och HTML blir text", async () => {
  const m = await parseMail(mail(["From: a@b.se", "Content-Type: text/html; charset=utf-8"], "<p>Hej</p><p>Vad kostar <b>salsa</b>?</p>"), { mapp: "INBOX", uid: 3, riktning: "in" });
  assert.match(m.messageId, /^saknas-INBOX-3-[0-9a-f]{12}$/);
  assert.equal(m.text, "Hej\nVad kostar salsa?");
});

test("nyhetsbrev, autosvar och robotar får inget utkast", async () => {
  const parse = (headers, body) => parseMail(mail(headers, body), { mapp: "INBOX", uid: 1, riktning: "in" });
  const egna = ["info@exempel.se", "webb@exempel.se"];
  assert.equal(skipReason(await parse(["From: kim@example.com"]), { egna }), null);
  assert.equal(skipReason(await parse(["From: nyheter@butik.se", "List-Unsubscribe: <mailto:x@butik.se>"]), { egna }), "massutskick");
  assert.equal(skipReason(await parse(["From: kim@example.com", "Auto-Submitted: auto-replied"]), { egna }), "automatiskt svar");
  assert.equal(skipReason(await parse(["From: no-reply@bokning.se"]), { egna }), "avsändare som inte tar emot svar");
  assert.equal(skipReason(await parse(["From: MAILER-DAEMON@oderland.com"]), { egna }), "avsändare som inte tar emot svar");
  assert.equal(skipReason(await parse(["From: info@exempel.se"]), { egna }), "från oss själva");
  assert.equal(skipReason(await parse(["From: kim@example.com"], ""), { egna }), "tomt mejl");
  // The contact form sends from our own address with the visitor in Reply-To: that one is answered.
  const form = await parse(["From: Webbplatsen <webb@exempel.se>", "Reply-To: kim@example.com"]);
  assert.equal(skipReason(form, { egna }), null);
  assert.equal(form.svaraTill, "kim@example.com");
});

test("sökorden är de ord som bär frågan", () => {
  assert.equal(ftsQuery("Hej! Jag undrar om jag kan byta kurs till salsa på torsdagar? Mvh Kim 0701234567"), '"byta" OR "kurs" OR "salsa" OR "torsdagar"');
  assert.equal(ftsQuery("Hej och tack"), "");
  assert.equal(ftsQuery('fråga om "citat" (parentes) NEAR'), '"citat" OR "parentes" OR "near"');
});

test("underlaget är kunskapsfilerna i namnordning och reglerna, utan README", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "kunskap-"));
  await mkdir(path.join(dir, "kunskap"));
  await writeFile(path.join(dir, "kunskap", "2-tjanst.md"), "## Bokning\nBoka i appen.");
  await writeFile(path.join(dir, "kunskap", "1-verksamhet.md"), "# Exempelbolaget\nVi finns på Storgatan 1.");
  await writeFile(path.join(dir, "kunskap", "README.md"), "Instruktioner till den som fyller i.");
  await writeFile(path.join(dir, "regler.md"), "## Ton\n- Hälsa med Hej.");
  const k = await knowledge({ MEJL_KUNSKAP: path.join(dir, "kunskap"), MEJL_REGLER: path.join(dir, "regler.md") });
  assert.equal(k.namn, "Exempelbolaget");
  assert.equal(k.text, "# Exempelbolaget\nVi finns på Storgatan 1.\n\n## Bokning\nBoka i appen.\n\n# Regler från verksamheten\n## Ton\n- Hälsa med Hej.");
  assert.equal((await knowledge({ MEJL_KUNSKAP: path.join(dir, "kunskap"), MEJL_REGLER: "/finns/inte", MEJL_NAMN: "Annat" })).namn, "Annat");
});

test("svaret hamnar i samma tråd, till den som ska ha det", async () => {
  const mejl = await parseMail(
    mail(["From: =?utf-8?Q?Kim_=C3=85kesson?= <kim@example.com>", "Subject: Byta kurs", "Message-ID: <a1@example.com>", "References: <y8@exempel.se>", "Date: Tue, 24 Nov 2026 10:00:00 +0100"]),
    { mapp: "INBOX", uid: 7, riktning: "in" },
  );
  const raw = (await composeReply({ fran: "info@exempel.se", mejl, svar: "Hej Kim,\n\nDet går bra." })).toString();
  assert.match(raw, /^To: kim@example\.com$/m);
  assert.match(raw, /^From: info@exempel\.se$/m);
  assert.match(raw, /^Subject: Re: Byta kurs$/m);
  assert.match(raw, /^In-Reply-To: <a1@example\.com>$/m);
  assert.match(raw, /^References: <y8@exempel\.se> <a1@example\.com>$/m);
  const back = await parseMail(raw, { mapp: "Drafts", uid: 1, riktning: "ut" });
  assert.equal(back.svarPa, "a1@example.com");
  assert.equal(back.text, "Hej Kim,\n\nDet går bra.");
  assert.match(back.helText, /Den 24 nov\. 2026 10:00 skrev Kim Åkesson:\n> Hej, kan jag byta kurs\?/);
});

test("frågan till modellen bär mejlet och tidigare svar, inte adresser", async () => {
  const mejl = await parseMail(mail(["From: Kim Ek <kim@example.com>", "Subject: Byta kurs", "Date: Tue, 24 Nov 2026 10:00:00 +0100"]), { mapp: "INBOX", uid: 7, riktning: "in" });
  const p = userPrompt(mejl, [{ amne: "Byte", datum: "2026-09-01T08:00:00.000Z", fraga: "Kan jag byta?", svar: "Ja, mejla oss." }]);
  assert.match(p, /<tidigare_1>\nÄmne: Byte\nDatum: 2026-09-01\n\nKunden skrev:\nKan jag byta\?\n\nVi svarade:\nJa, mejla oss\.\n<\/tidigare_1>/);
  assert.match(p, /<mejl>\nFrån: Kim Ek\nÄmne: Byta kurs/);
  assert.doesNotMatch(p, /kim@example\.com/);
  assert.match(userPrompt(mejl, []), /Inga liknande frågor hittades/);
});

test("frågan tas ur citatet i ett svar, i Apple Mail, Gmail och Outlook", () => {
  assert.equal(quotedText("Ja.\n\nDen 5 okt. 2026 kl. 09:00 skrev Anna <a@x.se>:\n> Kan jag byta?\n>\n> Mvh Anna\n>\n> Den 1 okt skrev Exempel <info@exempel.se>:\n>> gammalt"), "Kan jag byta?\n\nMvh Anna");
  assert.equal(quotedText("Yes.\n\nOn Mon, 5 Oct 2026 at 09:00, Kim <k@x.se> wrote:\n> Do you teach in English?"), "Do you teach in English?");
  assert.equal(quotedText("Okej.\n\nFrån: Kim <k@x.se>\nSkickat: den 16 oktober 2026 10:00\nTill: Exempel\nÄmne: Fråga\n\nHar ni salsa?"), "Har ni salsa?");
  assert.equal(quotedText("Bara ett nytt mejl."), "");
});

test("signaturen hamnar mellan svaret och citatet, och utelämnas när den saknas", async () => {
  const mejl = await parseMail(mail(["From: Kim <kim@example.com>", "Subject: Kvitto", "Message-ID: <k1@example.com>"], "Kan ni skicka kvittot igen?"), { mapp: "INBOX", uid: 1, riktning: "in" });
  const withSig = (await composeReply({ fran: "info@exempel.se", mejl, svar: "Hej Kim :)\n\nJag skickar det igen.\n\nHa en fin dag!", signatur: "\nAnna\nExempelbolaget\n" })).toString();
  const body = (await parseMail(withSig, { mapp: "x", uid: 2, riktning: "ut" })).helText;
  assert.match(body, /^Hej Kim :\)\n\nJag skickar det igen\.\n\nHa en fin dag!\n\nAnna\nExempelbolaget\n\nKim skrev:\n> Kan ni skicka kvittot igen\?$/);
  const without = (await composeReply({ fran: "info@exempel.se", mejl, svar: "Hej", signatur: "  \n" })).toString();
  assert.match((await parseMail(without, { mapp: "x", uid: 3, riktning: "ut" })).helText, /^Hej\n\nKim skrev:/);
});

test("källor på webben blir kunskap med adressen, och en trasig sida stoppar inget", async () => {
  const { knowledge, pageText } = await import("../lib/kunskap.js");
  const { mkdtemp, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = (await import("node:path")).default;
  const dir = await mkdtemp(path.join(tmpdir(), "kallor-"));
  await writeFile(path.join(dir, "kallor.txt"), "# kommentar\nhttps://x.se/kurser.md\nhttps://x.se/borta\nhttps://x.se/om\n");
  const pages = {
    "https://x.se/kurser.md": { ok: true, type: "text/markdown", body: "# Kurser\n\nSalsa måndagar." },
    "https://x.se/om": { ok: true, type: "text/html", body: "<html><nav>Meny</nav><p>Vi finns&nbsp;i Uppsala.</p><script>x()</script></html>" },
  };
  const fetchImpl = async (url) => {
    const p = pages[url];
    if (!p) return { ok: false, status: 404 };
    return { ok: true, status: 200, headers: { get: () => p.type }, text: async () => p.body };
  };
  const k = await knowledge({ MEJL_KUNSKAP: dir, MEJL_REGLER: path.join(dir, "r.md"), MEJL_MALLAR: dir, MEJL_KALLOR: path.join(dir, "kallor.txt") }, { fetchImpl });
  assert.match(k.text, /<sida url="https:\/\/x.se\/kurser.md">\n# Kurser\n\nSalsa måndagar./);
  assert.match(k.text, /Vi finns i Uppsala./);
  assert.doesNotMatch(k.text, /Meny|x\(\)/);
  assert.deepEqual(k.kallor.map((c) => c.ok), [true, false, true]);
  assert.equal(pageText("Bara text"), "Bara text");
});

test("citat: fler rubriker, radbrytna rubriker, och svar som står under citatet", () => {
  const q = "\n> Hej, när börjar kursen?";
  for (const head of ["mån 5 okt. 2026 kl. 09:00 skrev Anna Berg <anna@example.com>:", "2026-10-05 09:00 skrev Anna Berg:", "Den mån 5 okt. 2026 kl 09:00\nAnna Berg <anna@example.com>\nskrev:", "On Mon, Oct 5, 2026 at 9:00 AM Anna Berg\n<anna@example.com> wrote:"]) {
    assert.equal(stripQuoted(`Tack!\n\n${head}${q}`), "Tack!", head);
  }
  // Ordinary sentences are not headers.
  for (const text of ["Tisdag kl. 18:00 skrev jag till er om det här:\nkursen i salsa", "Den nya kursen, vad kostar den:\n500 kr?", "Lördag passar bäst:\nkl. 14:00", "Hej!\nFrån början var kursen 18:00 men i fredags skrev läraren så här i gruppen:\n\"vi börjar 19 i stället\"\nStämmer det?", "Hi\nOn your page it says 18:00 but the teacher wrote this to me:\nstart is at 19.\nWhich is right?", "Hej!\n5 oktober 2026 fick jag ett mejl där ni skrev följande:\nkursen är full.\nStämmer det?"]) assert.equal(stripQuoted(text), text);
  const under = "Den 5 okt. 2026 kl. 09:00 skrev Info <info@exempel.se>:\n> Vilken dag passar?\n\nTorsdag passar bra.";
  assert.equal(stripQuoted(under), "");
  assert.equal(belowQuote(under), "Torsdag passar bra.");
  assert.equal(belowQuote("Den 5 okt. 2026 kl. 09:00 skrev Info <info@exempel.se>:\nVilken dag passar?"), "", "ett omärkt citat är inte kundens ord");
});

test("HTML: entiteter en gång, och blockquote som citat", () => {
  assert.equal(htmlToText("<p>5 &lt; 6 &amp;lt; &aring;&#228;&#xF6; &euro;</p>"), "5 < 6 &lt; åäö €");
  assert.equal(stripQuoted(htmlToText("<div>Ja tack!</div><div>Den 5 okt. 2026 kl. 09:00 skrev Info:</div><blockquote><p>Vill du ha platsen?</p></blockquote>")), "Ja tack!");
  assert.equal(htmlToText("<blockquote>ett<br>två</blockquote>svar"), "> ett\n> två\nsvar");
});

test("bara ämne, bara bild och formulär från noreply får svar", async () => {
  const egna = ["info@exempel.se", "noreply@exempel.se"];
  const parse = (h, b = "") => parseMail(mail(h, b), { mapp: "INBOX", uid: 1, riktning: "in" });
  assert.equal(skipReason(await parse(["From: kim@example.com", "Subject: När öppnar ni?"]), { egna }), null);
  assert.equal(skipReason(await parse(["From: kim@example.com", "Subject: Re: SV:"]), { egna }), "tomt mejl");
  assert.equal(skipReason({ ...(await parse(["From: kim@example.com"])), bilagor: ["bild.png"] }, { egna }), null);
  assert.equal(skipReason(await parse(["From: noreply@exempel.se", "Reply-To: kim@example.com"], "Hej!"), { egna }), null);
  assert.equal(skipReason(await parse(["From: noreply@exempel.se", "Reply-To: noreply@annat.se"], "Hej!"), { egna }), "avsändare som inte tar emot svar");
});

test("frågan i ett långt mejl kommer först bland sökorden", () => {
  const long = Array.from({ length: 60 }, (_, i) => `utfyllnad${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`).join(" ");
  assert.match(ftsQuery(`${long}. Kan jag byta till bachata?`), /^"byta" OR "bachata"/);
});

test("citat från iPhone, där rubriken själv står bakom >", async () => {
  const raw = mail(["From: info@exempel.se", "Subject: Re: Kurs", "Message-ID: <i@x>"], "Ja det går bra!\n\nSkickat från min iPhone\n\n> 5 okt. 2026 kl. 09:00 skrev Anna <anna@example.com>:\n> \n> Kan jag byta till tisdag?\n");
  const m = await parseMail(raw, { mapp: "Sent", uid: 1, riktning: "ut" });
  assert.equal(m.citat, "Kan jag byta till tisdag?");
  assert.equal(m.text, "Ja det går bra!\n\nSkickat från min iPhone");
});

test("HTML från Outlook med radbrytning efter br: det citerade tas bort", async () => {
  const raw = mail(["From: a@example.com", "Subject: Re: Kurs", "Message-ID: <o@x>", "Content-Type: text/html; charset=utf-8"], '<p>Tisdag</p><hr><div id="divRplyFwdMsg"><b>Från:</b> USC &lt;i@u.se&gt;<br>\r\n<b>Skickat:</b> den 5 oktober 2026<br>\r\n<b>Till:</b> A<br>\r\n<b>Ämne:</b> Kurs<br>\r\n<br>\r\nVilken dag?</div>');
  const m = await parseMail(raw, { mapp: "INBOX", uid: 1, riktning: "in" });
  assert.equal(m.text, "Tisdag");
  assert.equal(m.citat, "Vilken dag?");
});

test("bara den hälsades namn döljs i tidigare svar, inte ord som liknar det", () => {
  const show = (svar) => userPrompt({ amne: "x", datum: "2026-10-05", helText: "Hej" }, [{ amne: "Kursen", datum: "2026-01-01", fraga: "Vad kostar kursen?\nPer", svar }]);
  assert.match(show("Hej! Kursen kostar 1200 kr per person. Vi ses!"), /Hej! Kursen kostar 1200 kr per person\. Vi ses!/);
  const per = show("Hej Per! Det kostar 1200 kr per person.");
  assert.match(per, /Hej \[namn\]! Det kostar 1200 kr per person\./);
  assert.match(per, /Vad kostar kursen\?\n\[namn\]/);
  assert.match(show("Hej Maj Berg, ja till 17 maj."), /Hej \[namn\] \[namn\], ja till 17 maj\./);
  assert.match(show("Hallå, Anna!\nJa."), /Hallå, \[namn\]!/);
  for (const h of ["Hej hej", "Hejhej", "Hey", "Good morning", "Bästa", "Hi there", "God eftermiddag", "Tack"]) assert.doesNotMatch(show(`${h} Anna!\nJa.`), /Anna/, h);
});

test("citat från Outlook på webben, under en rad med understreck", () => {
  const t = "Ja tack!\n\n________________________________\nFrån: USC <i@x.se>\nSkickat: den 5 oktober 2026 09:00\nTill: Anna <a@x.se>\nÄmne: Kurs\n\nVill du ha platsen?";
  assert.equal(stripQuoted(t), "Ja tack!");
  assert.equal(quotedText(t), "Vill du ha platsen?");
});
