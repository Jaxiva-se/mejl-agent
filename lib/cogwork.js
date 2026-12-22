/*
  Kurserna i CogWork (dans.se, idrott.se, minaaktiviteter.se), som kunskap till agenten: namn,
  termin, dag och tid, datum, plats, nivå, ålder, pris, om det går att boka och hur många
  platser som finns kvar. Hämtas vid varje körning, så att svaret om lediga platser är dagens.

  Bara den publika kurslistan: inga deltagare, inga bokningar, inga personuppgifter.

  Miljö: COGWORK_ORG (organisationen, till exempel uppsaladc), valfritt COGWORK_PORTAL
  (dans.se) och COGWORK_PW (secret, för kurser som inte visas publikt).
*/
const PORTALS = ["dans.se", "idrott.se", "minaaktiviteter.se"];
const DAYS = ["", "måndag", "tisdag", "onsdag", "torsdag", "fredag", "lördag", "söndag"];
const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'", nbsp: " ", ndash: "-", mdash: "-", aring: "å", auml: "ä", ouml: "ö", Aring: "Å", Auml: "Ä", Ouml: "Ö", eacute: "é" };
const decode = (s) => String(s ?? "").replace(/&(#\d+|#x[0-9a-f]+|\w+);/gi, (m, e) => (e[0] === "#" ? String.fromCodePoint(e[1] === "x" ? parseInt(e.slice(2), 16) : +e.slice(1)) : ENT[e] ?? m));
const plain = (html) => decode(String(html ?? "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
const hhmm = (t) => (t ? String(t).slice(0, 5) : "");

/** The courses as plain objects. Throws if the portal cannot be reached. */
export async function courses(env, { fetchImpl = fetch, today = new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Stockholm" }), log = () => {} } = {}) {
  const org = env.COGWORK_ORG;
  const portal = env.COGWORK_PORTAL || "dans.se";
  if (!/^[a-z0-9_-]{2,40}$/i.test(org ?? "")) throw new Error(`ogiltig organisation "${org}"`);
  if (!PORTALS.includes(portal)) throw new Error(`okänd portal "${portal}"`);
  const base = `https://${portal}/api/public`;
  const pw = env.COGWORK_PW ? `&pw=${encodeURIComponent(env.COGWORK_PW)}` : "";
  const get = async (url) => {
    const res = await fetchImpl(url, { headers: { Accept: "application/json", "User-Agent": "mejlagenten" }, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`${portal} svarade ${res.status}`);
    return res.json();
  };
  const events = (await get(`${base}/events/?org=${org}&verbose=1&lang=sv${pw}`)).events ?? [];
  const open = events.filter((e) => e.registration?.open).map((e) => e.id);
  const availability = {};
  for (let i = 0; i < open.length; i += 50) {
    try {
      Object.assign(availability, (await get(`${base}/eventsAvailability/?org=${org}&events=${open.slice(i, i + 50).join(",")}`)).events ?? {});
    } catch (e) {
      log(`Lediga platser gick inte att hämta för ${Math.min(50, open.length - i)} kurser: ${e.message}`);
    }
  }
  return events
    .filter((e) => e.registration?.showing !== false && !e.registration?.hidden)
    .map((e) => {
      const r = e.requirements ?? {};
      const s = e.schedule ?? {};
      const a = availability[e.id];
      const max = r.maxParticipants ?? a?.maxParticipants;
      const full = Boolean(a && max && a.numT >= max);
      const opensAt = e.registration?.periods?.startDirectReg?.slice(0, 10);
      const status = e.registration?.open ? (full ? "fullt" : a || !r.maxParticipants ? "går att boka" : "öppen för bokning, antal lediga platser är okänt just nu (kan vara full)") : opensAt && opensAt >= today ? `bokningen öppnar ${opensAt}` : s.end?.date && s.end.date < today ? "slut" : "går inte att boka";
      return {
        namn: plain(e.name),
        termin: e.grouping?.eventBlock?.name ?? "",
        dag: DAYS[Number(s.start?.dayOfWeek)] ?? "",
        tid: s.dayAndTimeInfo || [hhmm(s.start?.time), hhmm(s.end?.time)].filter(Boolean).join("-"),
        start: s.start?.date ?? "",
        slut: s.end?.date ?? "",
        tillfallen: s.numberOfPlannedOccasions ?? "",
        plats: plain(e.place),
        niva: plain(r.levelLong ?? r.levelShort).replace(/^från\s+/i, ""),
        alder: r.minAge || (r.maxAge && r.maxAge < 99) ? `${r.minAge ?? ""}-${r.maxAge && r.maxAge < 99 ? r.maxAge : ""} år` : "",
        pris: e.pricing?.basePriceInclVat != null ? `${e.pricing.basePriceInclVat} ${e.pricing.currency ?? "SEK"}` : "",
        status,
        platserKvar: a && max && !full ? Math.max(0, max - a.numT) : null,
        boka: e.registration?.url ?? "",
      };
    })
    .filter((c) => c.status !== "slut");
}

/** The courses as a knowledge section. */
export function coursesText(list, { portal = "dans.se", now = new Date() } = {}) {
  const when = now.toLocaleString("sv-SE", { timeZone: "Europe/Stockholm", dateStyle: "short", timeStyle: "short" });
  const rows = list.map((c) =>
    `- ${[
      c.namn,
      c.termin && `termin ${c.termin}`,
      [c.dag, c.tid].filter(Boolean).join(" "),
      c.start && `${c.start} till ${c.slut}`,
      c.tillfallen && `${c.tillfallen} tillfällen`,
      c.plats && `plats ${c.plats}`,
      c.niva && `nivå ${c.niva}`,
      c.alder && `ålder ${c.alder}`,
      c.pris && `pris ${c.pris}`,
      c.status,
      c.platserKvar != null && `${c.platserKvar} platser kvar`,
      c.boka && `bokas på ${c.boka}`,
    ].filter(Boolean).join(", ")}`,
  );
  return `# Kurser just nu\n\nFrån ${portal}, hämtat ${when}. Det här är dagens kurslista: priser, tider och lediga platser här gäller före äldre svar i arkivet. Bokning sker på ${portal}; agenten kan inte boka, avboka eller se vem som är anmäld.\n\n${rows.join("\n") || "Inga kurser visas just nu."}`;
}
