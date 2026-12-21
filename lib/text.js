/*
  Textarbete utan nätverk: läsa ett mejl till en rad i arkivet, ta bort citerade svar, avgöra
  vilka mejl agenten inte ska svara på, och göra sökord av en fråga.
*/
import { createHash } from "node:crypto";
import PostalMime from "postal-mime";

const MAX_TEXT = 20000;

const ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ensp: " ", emsp: " ", thinsp: " ", zwnj: "", zwj: "", shy: "",
  aring: "å", auml: "ä", ouml: "ö", Aring: "Å", Auml: "Ä", Ouml: "Ö", eacute: "é", Eacute: "É", egrave: "è", agrave: "à", uuml: "ü", Uuml: "Ü",
  aelig: "æ", AElig: "Æ", oslash: "ø", Oslash: "Ø", ccedil: "ç", ntilde: "ñ", szlig: "ß", euro: "€", pound: "£", sect: "§", deg: "°",
  ndash: "–", mdash: "—", hellip: "…", bull: "•", middot: "·", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", bdquo: "„", laquo: "«", raquo: "»", copy: "©", reg: "®", trade: "™", times: "×", frac12: "½",
};

/** HTML entities as characters, each decoded once ("&amp;lt;" is the text "&lt;"). */
export function decodeEntities(s) {
  return String(s).replace(/&(#\d{1,7}|#x[0-9a-f]{1,6}|[a-z][a-z0-9]{1,30});/gi, (m, e) => {
    if (e[0] !== "#") return Object.hasOwn(ENTITIES, e) ? ENTITIES[e] : m;
    const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    if (n === 160) return " ";
    return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : m;
  });
}

export function htmlToText(html) {
  const plain = String(html)
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<br\s*\/?>[ \t]*\r?\n?/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<(?!\/?blockquote\b)[^<>]+>/gi, "");
  // What stands in a blockquote is a quote: each line gets a ">" per level, as in a text mail.
  let depth = 0;
  let out = "";
  for (const part of plain.split(/(<\/?blockquote\b[^>]*>)/i)) {
    if (/^<blockquote/i.test(part)) depth++;
    else if (/^<\/blockquote/i.test(part)) depth = Math.max(0, depth - 1);
    else {
      out += depth ? part.trim().split("\n").map((l) => `${"> ".repeat(Math.min(depth, 5))}${l}`).join("\n") : part;
      continue;
    }
    out += "\n";
  }
  return decodeEntities(out)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Where the quoted earlier mail starts, in the mail clients our customers use. */
const QUOTE_START = [
  /^Den .{4,80} skrev .*:\s*$/i,
  /^On .{4,120} wrote:\s*$/i,
  /^-{2,}\s*(Ursprungligt meddelande|Original Message|Vidarebefordrat meddelande|Forwarded message)\s*-{2,}\s*$/i,
  /^(Från|From):\s.+$/i,
  /^_{10,}\s*$/,
];

// "mån 5 okt. 2026 kl. 09:00 skrev Anna <a@b.se>:" and "2026-10-05 09:00 skrev ...:", which may be
// wrapped over up to three lines. People write such lines too ("5 oktober 18:00 skrev läraren så
// här:"), so it takes a date first, a name after "skrev", and an address in the header or a quote
// (or an empty line) below it.
const WROTE_FIRST = /^(den\s|on\s|(mån|tis|ons|tors?|fre|lör|sön|mon|tues?|wed(nes)?|thu(rs?)?|fri|sat(ur)?|sun)(dag(en)?|day)?[.,]?\s|\d{1,4}[-/. ])/i;
const WHEN = /\b(19|20)\d\d\b|\b\d{1,2}[:.]\d{2}\b/;

/** How many lines from i make up a "... skrev ...:" header, or 0. */
function wroteLines(lines, i) {
  if (!WROTE_FIRST.test(lines[i].trim())) return 0;
  let joined = "";
  for (let n = 0; n < 3 && i + n < lines.length; n++) {
    const line = lines[i + n].trim();
    if (!line) return 0;
    joined = joined ? `${joined} ${line}` : line;
    if (joined.length > 300) return 0;
    if (!line.endsWith(":")) continue;
    const m = /^(.*?)\s(skrev|wrote)\b(.{0,160}):$/i.exec(joined);
    if (!m || !WHEN.test(m[1])) return 0;
    const [, before, , who] = m;
    if (/\S@\S/.test(who) || (!who.trim() && /\S@\S/.test(before))) return n + 1;
    const next = (lines[i + n + 1] ?? "").trim();
    const name = !who.trim() || /^\s["'“<]?\p{Lu}/u.test(who);
    return name && (!next || next.startsWith(">")) ? n + 1 : 0;
  }
  return 0;
}

/** Where the quoted earlier mail starts, as { at, antal } (lines in the header), or null. */
function quoteHead(lines) {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    // "From:" only counts as a quote header when "Sent/Skickat/Date/Datum" follows, as in Outlook.
    if (/^(Från|From):/i.test(line) && !/^(Skickat|Sent|Datum|Date):/i.test((lines[i + 1] ?? "").trim())) continue;
    if (QUOTE_START.some((re) => re.test(line))) return { at: i, antal: 1 };
    const antal = wroteLines(lines, i);
    if (antal) return { at: i, antal };
  }
  return null;
}

const toLines = (text) => String(text).replace(/\r\n/g, "\n").split("\n");

/** The new text of a mail, without the earlier mails quoted below it. */
export function stripQuoted(text) {
  const lines = toLines(text);
  const head = quoteHead(lines);
  const kept = lines.slice(0, head ? head.at : lines.length);
  while (kept.length && /^\s*(>.*)?$/.test(kept[kept.length - 1])) kept.pop();
  return kept
    .filter((l) => !/^\s*>/.test(l))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
  The answer written below the quote, when there is nothing above it: the lines after the quote
  header that are not quoted. Only when the quote is marked with ">", so that an unmarked quote
  is never taken for the customer's own words.
*/
export function belowQuote(text) {
  const lines = toLines(text);
  const head = quoteHead(lines);
  const rest = head ? lines.slice(head.at + head.antal) : lines;
  if (!rest.some((l) => /^\s*>/.test(l))) return "";
  return rest.filter((l) => !/^\s*>/.test(l)).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
  The mail that a reply quotes, as its own text: what follows the quote header, one level of
  ">" removed, the header lines of Outlook skipped, and older mails further down cut off.
  Empty when the reply quotes nothing.
*/
export function quotedText(text) {
  const lines = toLines(text);
  const head = quoteHead(lines);
  let body;
  if (head) {
    body = lines.slice(head.at + head.antal);
    // Outlook and forwards: "Från/Skickat/Till/Ämne" lines up to the first empty line, in Outlook on
    // the web below a line of underscores.
    if (/^(Från|From):|^-{2,}|^_{10,}/i.test(lines[head.at].trim())) {
      while (body.length && !body[0].trim()) body.shift();
      while (body.length && body[0].trim() && /^[\p{L} -]{2,20}:/u.test(body[0].trim())) body.shift();
    }
    // A quote marked with ">" ends where the marks end: what stands below is the answer.
    if (/^\s*>/.test(body.find((l) => l.trim()) ?? "")) body = body.filter((l) => /^\s*>/.test(l));
  } else {
    body = lines.filter((l) => /^\s*>/.test(l));
  }
  body = body.map((l) => l.replace(/^\s*> ?/, ""));
  // iPhone puts the "... skrev ...:" line itself behind the ">".
  while (body.length && !body[0].trim()) body.shift();
  const own = head ? null : quoteHead(body);
  return stripQuoted((own?.at === 0 ? body.slice(own.antal) : body).join("\n"));
}

// What the model can read, and the limits that keep a request small.
const READABLE = new Set(["image/jpeg", "image/png", "image/gif", "image/webp", "application/pdf"]);
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_FILES = 5;

/** Attachments Claude can read: { filnamn, typ, data (base64) }, at most five, each at most 5 MB. */
export function readableAttachments(attachments = []) {
  const out = [];
  for (const a of attachments ?? []) {
    const typ = String(a.mimeType ?? "").toLowerCase();
    const size = a.content?.byteLength ?? a.content?.length ?? 0;
    // Small images are logos and icons in signatures; a pasted screenshot is larger.
    if (!READABLE.has(typ) || !size || size > MAX_BYTES || (typ.startsWith("image/") && size < 15000)) continue;
    out.push({ filnamn: a.filename || "bilaga", typ, data: Buffer.from(a.content).toString("base64") });
    if (out.length >= MAX_FILES) break;
  }
  return out;
}

const header = (mail, name) => mail.headers?.find((h) => h.key === name)?.value?.trim() ?? "";
const address = (a) => (a?.address ?? "").toLowerCase();
const cleanId = (id) => String(id ?? "").trim().replace(/^<|>$/g, "");

/**
  One mail from IMAP as a row for the archive, plus what the reply needs.
  `riktning` is "in" (to us) or "ut" (from us).
*/
export async function parseMail(raw, { mapp, uid, riktning, mottaget }) {
  const mail = await PostalMime.parse(raw);
  const full = (mail.text || htmlToText(mail.html || "")).replace(/\r\n/g, "\n").trim();
  const references = header(mail, "references").split(/\s+/).map(cleanId).filter(Boolean);
  const svarPa = cleanId(mail.inReplyTo) || references.at(-1) || "";
  // The mail's own date, or when the server received it: without a date it would never be pruned.
  const datum = [mail.date, mottaget].map((d) => (d ? new Date(d) : null)).find((d) => d && !Number.isNaN(d.getTime()));
  return {
    messageId: cleanId(mail.messageId) || `saknas-${mapp}-${uid}-${createHash("sha256").update(raw).digest("hex").slice(0, 12)}`,
    svarPa,
    references,
    riktning,
    mapp,
    uid,
    fran: address(mail.from),
    franNamn: mail.from?.name ?? "",
    svaraTill: address(mail.replyTo?.[0]) || address(mail.from),
    till: (mail.to ?? []).map(address).filter(Boolean).join(", "),
    amne: (mail.subject ?? "").trim().slice(0, 300),
    datum: datum ? datum.toISOString() : "",
    text: (stripQuoted(full) || belowQuote(full)).slice(0, MAX_TEXT),
    citat: quotedText(full).slice(0, MAX_TEXT),
    helText: full.slice(0, MAX_TEXT),
    bilagor: (mail.attachments ?? []).map((a) => a.filename).filter(Boolean),
    // Images and PDFs the model can read, for the draft only. Never stored in the archive.
    bilagaData: readableAttachments(mail.attachments),
    huvuden: Object.fromEntries((mail.headers ?? []).map((h) => [h.key, h.value])),
  };
}

const ROBOT = /(^|[._+-])(no-?reply|do-?not-?reply|noreply|mailer-daemon|postmaster|bounce[s]?|notification[s]?|newsletter|nyhetsbrev)([._+-]|@)/i;

/**
  Why the agent leaves this mail alone, or null when it should write a draft.
  Newsletters, automatic replies and bounces are never answered. `egna` are our own addresses:
  mail from them is skipped unless it is the contact form, which sets Reply-To to the visitor.
*/
export function skipReason(m, { egna = [] } = {}) {
  const h = m.huvuden ?? {};
  const auto = (h["auto-submitted"] ?? "").toLowerCase();
  if (auto && auto !== "no") return "automatiskt svar";
  if (h["x-autoreply"] || h["x-autorespond"] || h["x-auto-response-suppress"]) return "automatiskt svar";
  if (/^(bulk|list|junk)$/i.test((h["precedence"] ?? "").trim())) return "massutskick";
  if (h["list-unsubscribe"] || h["list-id"]) return "massutskick";
  if (/^(multipart\/report)/i.test(h["content-type"] ?? "")) return "studs";
  const own = egna.map((e) => e.toLowerCase());
  // The contact form often sends from noreply@ with the visitor in Reply-To: then the visitor counts.
  const form = own.includes(m.fran) && m.svaraTill && !own.includes(m.svaraTill);
  if (ROBOT.test(form ? m.svaraTill : m.fran)) return "avsändare som inte tar emot svar";
  if (own.includes(m.fran) && (m.svaraTill === m.fran || own.includes(m.svaraTill))) return "från oss själva";
  if (!m.svaraTill) return "ingen avsändare";
  // A question can be in the subject alone, in a picture, or in a forwarded mail.
  if (!m.text && !String(m.amne ?? "").replace(/^\s*((re|sv|vb|fw|fwd)\s*:\s*)+/i, "").trim() && !m.bilagor?.length) return "tomt mejl";
  return null;
}

// Words that say nothing about what a mail is about.
const STOP = new Set(
  `och att det som inte för med har jag den till var men ett han hon vi ni de om så kan man från eller när nu
   min mitt mina din ditt dina sig vad hur här där ska skulle vill vara blir blev också bara mycket efter under
   över utan mot vid hos alla allt något någon inga inget hej hejsan tack hälsningar vänliga mvh tjena god
   the and for you that this with have from are was will your our can not but would could please thanks regards
   hello dear best kind undrar skulle gärna finns får gör göra vore tacksam svar fråga frågor mejl mail`.split(/\s+/),
);

/**
  An FTS5 expression of the words that carry a mail's meaning: any of them may match, and the
  ranking (bm25) puts the mails that share the rarest words first.
*/
export function ftsQuery(text, { max = 40 } = {}) {
  const seen = new Set();
  // The sentences that ask something come first, so that a long mail does not lose its question.
  const parts = String(text).match(/[^.!?\n]+[.!?]*/g) ?? [];
  const ordered = [...parts.filter((p) => p.includes("?")), ...parts.filter((p) => !p.includes("?"))].join(" ");
  for (const word of ordered.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []) {
    if (STOP.has(word) || /^\d+$/.test(word)) continue;
    seen.add(word);
    if (seen.size >= max) break;
  }
  return [...seen].map((w) => `"${w}"`).join(" OR ");
}
