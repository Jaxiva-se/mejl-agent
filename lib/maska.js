/*
  Maskar personuppgifter i text som skickas till AI-tjänsten: personnummer, telefonnummer,
  kortnummer, kontonummer och e-postadresser. Agenten behöver dem aldrig för att skriva ett
  svar, och de ska inte lämna brevlådan i onödan. Arkivet i databasen är omaskat.

  Namn maskeras inte, och inte det som står i bilder och PDF:er.
*/

const ISO_DATE = /\d{4}-\d{2}-\d{2}/;

/** The check digit that every payment card number has. */
function luhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let n = Number(digits[digits.length - 1 - i]);
    if (i % 2) n = n * 2 > 9 ? n * 2 - 9 : n * 2;
    sum += n;
  }
  return sum % 10 === 0;
}

/**
  Digits that may be a card number, masked when the check digit is right. What follows the number
  ("12/27", a security code) can have come along, so each shorter run of whole groups is tried too.
*/
function card(m) {
  if (ISO_DATE.test(m)) return m;
  for (let end = m.length; end > 0; end = Math.max(m.lastIndexOf(" ", end - 1), m.lastIndexOf("-", end - 1))) {
    const digits = m.slice(0, end).replace(/\D/g, "");
    if (digits.length < 13) break;
    if (luhn(digits)) return `[kortnummer]${m.slice(end)}`;
  }
  return m;
}

// An amount ("12 500,00"), a time span ("18.00-19.30") or a date ("5.10.2026") after the word konto.
const NOT_ACCOUNT = /^(?:\d{1,3}(?:[ .]\d{3})*,\d{2}|\d{1,2}\.\d{2} ?[–-] ?\d{1,2}\.\d{2}|\d{1,2}\.\d{1,2}\.(?:19|20)\d{2})$/;
const account = (m, word, digits, kr) => (kr || NOT_ACCOUNT.test(digits) ? m : `${word}[kontonummer]`);

/**
  Phone numbers. Swedish: +46, 0046, +46 (0), 0 or (0..), then 7 to 9 digits, on one line. A slash
  only after the area code ("070/123 45 67"), dots only between whole groups ("070.123.45.67", not
  "09.00 10.00"), and never a date ("05-10 2026"). Foreign: + and at least eight digits.
*/
export const TELEFON = /(?:(?:\+|\b00)46[ \t.–-]*(?:\(0\))?(?:[ \t\u00a0.–-]{0,3}\d){7,9}|\+(?!46)[1-9]\d{0,2}(?:[ ().–-]{0,3}\d){7,12}|\(0\d{1,3}\)(?:[ \t–-]{0,3}\d){5,8}|(?<![\d.])0\d{1,3}\.(?:\d{5,8}|\d{2,3}(?:\.\d{2,3}){2,3})(?!\.?\d)|(?<![\d–-])(?!0\d[ .–-]\d{1,2}[ .–-]{1,3}(?:19|20)\d{2}(?!\d))0(?:(?:8 ?\/ ?(?=\d{3})|\d{2,3} ?\/ ?)\d(?:[ \t\u00a0–-]{0,3}\d){4,7}|(?:[ \t\u00a0–-]{0,3}\d){7,9}))\d{0,2}\b/g;

// What an account number follows: a word for it, or the name of a bank.
const KONTO = "clearing(?:nr|nummer|numret)?|(?:bank|spar|löne|privat)?konto(?:t|n|nr|nummer|numret)?|bankuppgifter(?:na)?|(?:bank )?account(?: ?(?:number|no|nr))?|bankgiro(?:t|nr|nummer)?|plusgiro(?:t|nr|nummer)?|bg|pg|swedbank|nordea|handelsbanken|seb|danske bank|länsförsäkringar|sparbanken|ica banken|skandia(?:banken)?|avanza|nordnet|sbab|lunar|revolut";
// Words between them that say it is another number.
const ANNAT = "bokning|booking|order|kurs|course|faktura|invoice|kund|customer|medlem|ref|ocr|artik";

const RULES = [
  // IBAN: SE plus 22 digits, with or without spaces.
  [/\bSE\d{2}(?:\s?\d{4}){5}\b/gi, "[kontonummer]"],
  // Clearing and account numbers, bankgiro and plusgiro: at least six digits after the word, in the
  // same sentence, and not when another kind of number is named in between.
  // The number may stand on the next line, when the word ends its own.
  [new RegExp(`((?<!\\p{L})(?:${KONTO})(?!\\p{L})(?: ?nr)?[.:]?(?: *\\n\\s{0,5})?(?:(?!${ANNAT}|[.!?]\\s)[^\\d\\n]){0,30})(?!\\d{4}-\\d{2}-\\d{2}(?!\\d))(\\d(?:[ ,.–-]{0,2}\\d){5,})( ?(?:kr|sek|:-)(?!\\p{L}))?`, "giu"), account],
  // Clearing number with its check digit, then the account: "8327-9 123 456 789-0".
  [/(?<!\d)[1-9]\d{3}-\d[ ,]{1,2}\d(?:[ -]?\d){5,9}(?!\d)/g, "[kontonummer]"],
  // Card numbers: four groups of four as they stand, else 13 to 19 digits with the right check digit.
  [/(?<!\d)\d{4}([ -]?)\d{4}\1\d{4}\1\d{4}(?!\d)/g, "[kortnummer]"],
  [/(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g, card],
  // Personnummer and samordningsnummer: (19|20)YYMMDD-XXXX or YYMMDD-XXXX, with a dash, a space, both or neither.
  [/(?<!\d)(?:19|20)?\d{2}(?:0[1-9]|1[0-2])(?:[06][1-9]|[1278]\d|[39][01])[ \u00a0]?[-+–]?[ \u00a0]?\d{4}(?!\d)/g, "[personnummer]"],
  [TELEFON, "[telefon]"],
  // E-mail addresses.
  [/\b[\w.+-]{1,64}@[\w-]+(?:\.[\w-]+)+\b/g, "[e-post]"],
];

export function mask(text) {
  // Spaces and hyphens that only look like the ordinary ones, as in text pasted from a web page.
  let s = String(text ?? "").replace(/[\u00a0\u2007\u202f]/g, " ").replace(/[\u2010\u2011]/g, "-");
  for (const [re, label] of RULES) s = s.replace(re, label);
  return s;
}
