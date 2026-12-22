import { test } from "node:test";
import assert from "node:assert/strict";
import { courses, coursesText } from "../lib/cogwork.js";
import { knowledge } from "../lib/kunskap.js";

const EVENTS = {
  events: [
    { id: 1, name: "Salsa 1", place: "Sal A", grouping: { eventBlock: { name: "VT 2027" } }, schedule: { start: { dayOfWeek: 1, time: "18:00:00", date: "2027-01-18" }, end: { time: "19:00:00", date: "2027-04-12" }, numberOfPlannedOccasions: 12 }, requirements: { maxParticipants: 20, levelShort: "Nybörjare" }, pricing: { basePriceInclVat: 1650, currency: "SEK" }, registration: { open: true, url: "https://dans.se/x/1" } },
    { id: 2, name: "Bachata 2", schedule: { start: { dayOfWeek: 3, date: "2027-01-20" }, end: { date: "2027-04-14" } }, requirements: {}, registration: { open: false, periods: { startDirectReg: "2027-01-05T00:00" } } },
    { id: 3, name: "Gammal kurs", schedule: { end: { date: "2026-05-01" } }, registration: { open: false } },
    { id: 4, name: "Dold", registration: { hidden: true } },
  ],
};
const fetchImpl = async (url) => {
  const body = url.includes("eventsAvailability") ? { events: { 1: { numT: 17 } } } : EVENTS;
  assert.doesNotMatch(url, /pw=/);
  return { ok: true, json: async () => body };
};

test("kurslistan från CogWork blir kunskap med lediga platser, utan gamla och dolda kurser", async () => {
  const list = await courses({ COGWORK_ORG: "exempel" }, { fetchImpl, today: "2026-12-02" });
  assert.deepEqual(list.map((c) => c.namn), ["Salsa 1", "Bachata 2"]);
  assert.equal(list[0].platserKvar, 3);
  assert.equal(list[1].status, "bokningen öppnar 2027-01-05");
  const sameDay = await courses({ COGWORK_ORG: "exempel" }, { fetchImpl, today: "2027-01-05" });
  assert.equal(sameDay[1].status, "bokningen öppnar 2027-01-05");
  const text = coursesText(list, { now: new Date("2026-12-02T10:00:00Z") });
  assert.match(text, /- Salsa 1, termin VT 2027, måndag 18:00-19:00, 2027-01-18 till 2027-04-12, 12 tillfällen, plats Sal A, nivå Nybörjare, pris 1650 SEK, går att boka, 3 platser kvar, bokas på https:\/\/dans.se\/x\/1/);
  await assert.rejects(courses({ COGWORK_ORG: "a b" }, { fetchImpl }), /ogiltig organisation/);
});

test("kurserna hamnar i kunskapen, och en nere portal stoppar inget", async () => {
  const env = { COGWORK_ORG: "exempel", MEJL_KUNSKAP: "/finns-inte", MEJL_REGLER: "/finns-inte", MEJL_MALLAR: "/finns-inte", MEJL_KALLOR: "/finns-inte" };
  const k = await knowledge(env, { fetchImpl });
  assert.match(k.text, /^# Kurser just nu/m);
  assert.deepEqual(k.kallor, [{ url: "dans.se (2 kurser)", ok: true, fel: undefined }]);
  const down = await knowledge(env, { fetchImpl: async () => ({ ok: false, status: 503 }) });
  assert.match(down.text, /gick inte att hämta\. Du vet alltså inte/);
  assert.doesNotMatch(down.text, /Salsa 1/);
  assert.equal(down.kallor[0].ok, false);
});
