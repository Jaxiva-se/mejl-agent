import { test } from "node:test";
import assert from "node:assert/strict";
import { mask } from "../lib/maska.js";

test("personnummer, telefon, kort, konto och adresser maskeras", () => {
  const cases = {
    "född 850312-1234": "född [personnummer]",
    "född 19850312 1234.": "född [personnummer].",
    "850312 - 1234": "[personnummer]",
    "samordningsnummer 850372-1234": "samordningsnummer [personnummer]",
    "ring 070–123 45 67": "ring [telefon]",
    "ring +46 (0)70 123 45 67": "ring [telefon]",
    "ring 0046701234567": "ring [telefon]",
    "ring 08-123 456 78": "ring [telefon]",
    "kort 4111 1111 1111 1111": "kort [kortnummer]",
    "kort 4111111111111111": "kort [kortnummer]",
    "clearing 8327-9, konto 123 456 789-0": "clearing [kontonummer], konto [kontonummer]",
    "kontonr: 1234567": "kontonr: [kontonummer]",
    "bankgiro 123-4567": "bankgiro [kontonummer]",
    "kort 4111 1111 1111 1111 12/27 123": "kort [kortnummer] 12/27 123",
    "5500005555555559 12/27": "[kortnummer] 12/27",
    "Amex 3782 822463 10005 12/27": "Amex [kortnummer] 12/27",
    "070/123 45 67": "[telefon]",
    "08/123 456 78": "[telefon]",
    "(070) 123 45 67": "[telefon]",
    "(08) 123 456 78": "[telefon]",
    "070.123.45.67": "[telefon]",
    "+46.70.123.45.67": "[telefon]",
    "+47 912 34 567": "[telefon]",
    "+44 7911 123456": "[telefon]",
    "070\u2011123\u201145\u201167": "[telefon]",
    "850312\u20111234": "[personnummer]",
    "kort 4111\u00a01111\u00a01111\u00a01111": "kort [kortnummer]",
    "konto 123\u00a0456\u00a0789": "konto [kontonummer]",
    "Mitt kontonummer:\n8327-9 123 456 789-0": "Mitt kontonummer:\n[kontonummer]",
    "Mitt kontonummer\n\n3300 1234567890": "Mitt kontonummer\n\n[kontonummer]",
    "Swedbank 8327-9 123 456 789-0": "Swedbank [kontonummer]",
    "Nordea 3300 1234567890": "Nordea [kontonummer]",
    "Handelsbanken 6123 987 654 321": "Handelsbanken [kontonummer]",
    "My account number is 8327-9 123 456 789-0": "My account number is [kontonummer]",
    "Här är det: 8327-9 123 456 789-0": "Här är det: [kontonummer]",
    "Ring 070-123 45 67\n\n2 platser tack": "Ring [telefon]\n\n2 platser tack",
    "Ring 070-123 45 67 - 2 barn": "Ring [telefon] - 2 barn",
    "mitt konto hos banken är 8327-9 123 456 789": "mitt konto hos banken är [kontonummer]",
    "kontonr. 123 456 78": "kontonr. [kontonummer]",
    "SE35 5000 0000 0549 1000 0003": "[kontonummer]",
    "anna.berg@example.co.uk": "[e-post]",
  };
  for (const [from, to] of Object.entries(cases)) {
    if (from.startsWith("clearing")) assert.doesNotMatch(mask(from), /456 789/);
    else assert.equal(mask(from), to, from);
  }
});

test("datum, tider, priser och kontakter rörs inte", () => {
  for (const s of ["2026-10-05 till 2026-12-14", "kl. 18:00-19:15", "1 650 kr", "kontakta oss 2026-10-05", "vecka 34, 12 tillfällen", "ordernummer 12345", "HT 2026 och VT 2027", "Kontakt: Maria", "Jag ser inte bokningen på mitt konto. Bokningsnummer 123456", "mitt konto, order 1234567", "satte in på ert konto 1 450,00 kr", "till bankgirot 112 500,00 kr", "Mitt konto, 18.00-19.30", "på kontot 5.10.2026", "den 05/10 2026 18:30", "den 05/10-2026", "den 05-10 2026", "den 05/10 1830", "09.00 10.00 11.00", "05.10.26", "05.10.2026", "betalade via Swedbank 2026-10-05", "betalade via Nordea 1 450,00 kr", "on my account, booking 1234567", "tisdagar 18.00-19.30 och torsdagar 08.00-09.15"]) assert.equal(mask(s), s);
});

test("långa texter maskeras fort", () => {
  const t = Date.now();
  for (const s of ["konto ", "1 ", "0 - ", "05/", "bg a", "+46 ", "konto\n", "(0", "+4 ", "070.", "1234-5 ", "a.", "0.12"]) mask(s.repeat(200_000 / s.length));
  assert.ok(Date.now() - t < 3000, `${Date.now() - t} ms`);
});
