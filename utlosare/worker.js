/*
  Utlösaren: en Cloudflare Worker som startar mejlagentens körning i GitHub Actions varje timme
  inom arbetstiden, i svensk tid (sommartid sköts av sig själv). GitHubs eget schema hoppar
  ofta över körningar; Cloudflares gör inte det.

  Den visar också en adminsida med läget för varje brevlåda: senaste körningar, veckans utkast,
  träffsäkerhet och uppskattad kostnad. Bara antal, aldrig mejl eller personuppgifter. Sidan
  kräver nyckeln: https://<worker>/?nyckel=...

  Miljö (wrangler.toml och secrets): REPO (ägare/namn), GREN (main), TIMMAR ("9-17"), PA
  ("true" för att köra), BREVLADOR (JSON: [{ "namn", "d1" }], d1 är bindningens namn),
  GITHUB_TOKEN (secret: får starta flöden i repot), NYCKEL (secret: för adminsidan).
*/
import { cost } from "../lib/priser.js";

const GH = "https://api.github.com";

function headers(env) {
  return { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: "application/vnd.github+json", "User-Agent": "mejlagenten-utlosare" };
}

/** The hour in Sweden, 0 to 23. */
export function swedishHour(now) {
  return Number(new Intl.DateTimeFormat("sv-SE", { hour: "2-digit", hourCycle: "h23", timeZone: "Europe/Stockholm" }).format(now));
}

/** Starts a run if it is working hours and the agent is on. Returns what it did. */
export async function trigger(env, { now = new Date(), fetchImpl = fetch } = {}) {
  if (env.PA !== "true") return { startad: false, varfor: "avstängd" };
  const [from, to] = String(env.TIMMAR || "9-17").split("-").map(Number);
  const hour = swedishHour(now);
  if (hour < from || hour > to) return { startad: false, varfor: `utanför ${from}-${to}` };
  const res = await fetchImpl(`${GH}/repos/${env.REPO}/actions/workflows/mejl.yml/dispatches`, {
    method: "POST",
    headers: headers(env),
    body: JSON.stringify({ ref: env.GREN || "main", inputs: { lage: "kor" } }),
  });
  if (res.status !== 204) throw new Error(`GitHub svarade ${res.status}`);
  return { startad: true };
}

const DAY = 24 * 60 * 60 * 1000;
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

/** Counts for one mailbox from its database binding. */
export async function mailboxStatus(db, now = new Date()) {
  const week = new Date(now.getTime() - 7 * DAY).toISOString();
  const one = async (sql, ...p) => (await db.prepare(sql).bind(...p).all()).results ?? [];
  const drafts = await one(`SELECT atgard, COUNT(*) AS n FROM utkast WHERE skapad >= ? GROUP BY atgard`, week);
  const [last] = await one(`SELECT MAX(skapad) AS t FROM utkast`);
  const [hit] = await one(`SELECT SUM(CASE WHEN grad = 'skickat nästan som det var' THEN 1 ELSE 0 END) AS bra, COUNT(*) AS alla FROM larande WHERE grad <> 'missat svar' AND skapad >= ?`, week);
  const [archive] = await one(`SELECT COUNT(*) AS n FROM mejl`);
  const used = {};
  for (const r of await one(`SELECT modell, SUM(in_tok) AS i, SUM(ut_tok) AS u, SUM(cache_las) AS cl, SUM(cache_skriv) AS cs FROM forbrukning WHERE dag >= ? GROUP BY modell`, week.slice(0, 10))) {
    used[r.modell] = { in: r.i, ut: r.u, cacheLas: r.cl, cacheSkriv: r.cs };
  }
  const by = Object.fromEntries(drafts.map((d) => [d.atgard, d.n]));
  return {
    utkast: by.utkast ?? 0,
    hoppade: by.hoppa_over ?? 0,
    fel: by.fel ?? 0,
    senasteUtkast: last?.t ?? null,
    traff: hit?.alla ? Math.round((100 * hit.bra) / hit.alla) : null,
    arkiv: archive?.n ?? 0,
    kostnad: cost(used).dollar,
  };
}

/** The admin page. */
export async function status(request, env, { now = new Date(), fetchImpl = fetch } = {}) {
  const url = new URL(request.url);
  if (!env.NYCKEL || url.searchParams.get("nyckel") !== env.NYCKEL) return new Response("Fel nyckel", { status: 401 });
  const boxes = JSON.parse(env.BREVLADOR || "[]");
  const rows = [];
  for (const b of boxes) {
    try {
      rows.push({ namn: b.namn, ...(await mailboxStatus(env[b.d1], now)) });
    } catch (e) {
      rows.push({ namn: b.namn, fel_: e.message });
    }
  }
  let runs = [];
  try {
    const r = await fetchImpl(`${GH}/repos/${env.REPO}/actions/workflows/mejl.yml/runs?per_page=10`, { headers: headers(env) });
    runs = (await r.json()).workflow_runs ?? [];
  } catch {
    runs = [];
  }
  const when = (t) => (t ? new Date(t).toLocaleString("sv-SE", { timeZone: "Europe/Stockholm", dateStyle: "short", timeStyle: "short" }) : "aldrig");
  const html = `<!doctype html><html lang="sv"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Mejlagenten</title>
<style>body{font:15px/1.5 system-ui,sans-serif;margin:0;padding:24px 16px;background:#f6f6f4;color:#1d1f22}main{max-width:760px;margin:auto}h1{font-size:22px}h2{font-size:16px;margin-top:28px}
table{width:100%;border-collapse:collapse;background:#fff;border:1px solid #ddd}td,th{padding:8px 10px;border-top:1px solid #eee;text-align:left;font-variant-numeric:tabular-nums}th{font-weight:600;background:#fafafa}
.ok{color:#2f7d5b}.fel{color:#b23a48}@media(prefers-color-scheme:dark){body{background:#17181b;color:#ecebe8}table{background:#1f2125;border-color:#34363b}td,th{border-color:#34363b}th{background:#26282c}}</style></head><body><main>
<h1>Mejlagenten</h1><p>Senaste sju dagarna. Uppdaterad ${esc(when(now))}.</p>
<h2>Brevlådor</h2><table><tr><th>Brevlåda</th><th>Utkast</th><th>Överhoppade</th><th>Fel</th><th>Träff</th><th>Kostnad</th><th>Senaste utkast</th><th>Arkiv</th></tr>
${rows.map((r) => (r.fel_ ? `<tr><td>${esc(r.namn)}</td><td colspan="7" class="fel">${esc(r.fel_)}</td></tr>` : `<tr><td>${esc(r.namn)}</td><td>${r.utkast}</td><td>${r.hoppade}</td><td class="${r.fel ? "fel" : ""}">${r.fel}</td><td>${r.traff == null ? "–" : `${r.traff} %`}</td><td>${r.kostnad.toFixed(2).replace(".", ",")} $</td><td>${esc(when(r.senasteUtkast))}</td><td>${r.arkiv}</td></tr>`)).join("")}
</table><h2>Senaste körningarna</h2><table><tr><th>Start</th><th>Utlöst av</th><th>Resultat</th></tr>
${runs.map((r) => `<tr><td>${esc(when(r.created_at))}</td><td>${r.event === "schedule" ? "GitHubs schema" : "utlösaren eller hand"}</td><td class="${r.conclusion === "success" ? "ok" : r.conclusion === "failure" ? "fel" : ""}">${esc(r.conclusion ?? r.status)}</td></tr>`).join("")}
</table></main></body></html>`;
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(trigger(env));
  },
  async fetch(request, env) {
    return status(request, env);
  },
};
