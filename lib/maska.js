/*
  Maskar personuppgifter i text som skickas till Claude: personnummer, telefonnummer,
  kortnummer, kontonummer och e-postadresser. Agenten behöver dem aldrig för att skriva ett
  svar, och de ska inte lämna brevlådan i onödan. Arkivet i databasen är omaskat.
*/

const RULES = [
  // IBAN: SE plus 22 digits, with or without spaces.
  [/\bSE\d{2}(?:\s?\d{4}){5}\b/gi, "[kontonummer]"],
  // Card numbers: 13 to 19 digits, in groups or not.
  [/\b(?:\d[ -]?){12,18}\d\b/g, "[kortnummer]"],
  // Personnummer and samordningsnummer: (19|20)YYMMDD-XXXX or YYMMDD-XXXX, with or without dash.
  [/\b(?:19|20)?\d{2}(?:0[1-9]|1[0-2])(?:[06][1-9]|[1278]\d|[39][01])[-+]?\d{4}\b/g, "[personnummer]"],
  // Swedish phone numbers: +46 or 0, then 7 to 10 digits with spaces or dashes.
  [/(?:\+46|\b0)(?:[\s-]?\d){7,10}\b/g, "[telefon]"],
  // E-mail addresses.
  [/\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g, "[e-post]"],
];

export function mask(text) {
  let s = String(text ?? "");
  for (const [re, label] of RULES) s = s.replace(re, label);
  return s;
}
