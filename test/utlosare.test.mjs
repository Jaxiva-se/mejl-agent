import { test } from "node:test";
import assert from "node:assert/strict";
import { mailboxStatus, status, swedishHour, trigger } from "../utlosare/worker.js";

test("utlösaren startar bara inom arbetstiden i svensk tid, och bara när agenten är på", async () => {
  const sent = [];
  const fetchImpl = async (url, init) => (sent.push({ url, init }), { status: 204 });
  const env = { PA: "true", REPO: "ägare/repo", GITHUB_TOKEN: "t", TIMMAR: "9-17" };
  // 08:13 UTC in winter is 09:13 in Sweden; in summer 07:13 UTC is 09:13.
  assert.equal(swedishHour(new Date("2026-12-02T08:13:00Z")), 9);
  assert.equal(swedishHour(new Date("2026-06-02T07:13:00Z")), 9);
  assert.deepEqual(await trigger(env, { now: new Date("2026-12-02T08:13:00Z"), fetchImpl }), { startad: true });
  assert.equal(sent[0].url, "https://api.github.com/repos/ägare/repo/actions/workflows/mejl.yml/dispatches");
  assert.deepEqual(JSON.parse(sent[0].init.body), { ref: "main", inputs: { lage: "kor" } });
  assert.equal(sent[0].init.headers.Authorization, "Bearer t");
  assert.deepEqual(await trigger(env, { now: new Date("2026-12-02T17:13:00Z"), fetchImpl }), { startad: false, varfor: "utanför 9-17" });
  assert.deepEqual(await trigger({ ...env, PA: "" }, { now: new Date("2026-12-02T10:13:00Z"), fetchImpl }), { startad: false, varfor: "avstängd" });
  await assert.rejects(trigger(env, { now: new Date("2026-12-02T10:13:00Z"), fetchImpl: async () => ({ status: 403 }) }), /GitHub svarade 403/);
});

/** A stand-in for a D1 binding that answers by the start of the SQL. */
function fakeD1(answers) {
  return { prepare: (sql) => ({ bind: () => ({ all: async () => ({ results: answers.find(([k]) => sql.includes(k))?.[1] ?? [] }) }) }) };
}

test("adminsidan kräver nyckeln och visar bara antal", async () => {
  const db = fakeD1([
    ["GROUP BY atgard", [{ atgard: "utkast", n: 12 }, { atgard: "hoppa_over", n: 5 }]],
    ["MAX(skapad)", [{ t: "2026-12-02T09:00:00Z" }]],
    ["FROM larande", [{ bra: 3, alla: 4 }]],
    ["COUNT(*) AS n FROM mejl", [{ n: 8520 }]],
    ["FROM forbrukning", [{ modell: "claude-sonnet-5-6", i: 1_000_000, u: 0, cl: 0, cs: 0 }]],
  ]);
  assert.deepEqual(await mailboxStatus(db), { utkast: 12, hoppade: 5, fel: 0, senasteUtkast: "2026-12-02T09:00:00Z", traff: 75, arkiv: 8520, kostnad: 2 });
  const env = { NYCKEL: "hemlig", BREVLADOR: JSON.stringify([{ namn: "udc", d1: "DB_UDC" }]), DB_UDC: db, REPO: "a/b", GITHUB_TOKEN: "t" };
  assert.equal((await status(new Request("https://x/?nyckel=fel"), env)).status, 401);
  const fetchImpl = async () => ({ json: async () => ({ workflow_runs: [{ created_at: "2026-12-02T08:13:00Z", event: "workflow_dispatch", conclusion: "success" }] }) });
  const html = await (await status(new Request("https://x/?nyckel=hemlig"), env, { fetchImpl })).text();
  assert.match(html, /<td>udc<\/td><td>12<\/td><td>5<\/td><td class="">0<\/td><td>75 %<\/td><td>2,00 \$<\/td>/);
  assert.match(html, /utlösaren eller hand<\/td><td class="ok">success/);
});

test("larmet säger läget och länken, inget mer", async () => {
  const { composeAlarm } = await import("../larm.mjs");
  const raw = String(await composeAlarm({ till: "info@example.se", fran: "info@example.se", lage: "kor", brevlada: "info", lank: "https://github.com/a/b/actions/runs/1" }));
  assert.match(raw, /Subject: Mejlagenten stannade \(kor\)/);
  assert.match(raw, /Auto-Submitted: auto-generated/);
  assert.match(raw, /actions\/runs\/1/);
});

test("vakten larmar när de senaste körningarna saknas eller har misslyckats", async () => {
  const { expectedSlots, watch } = await import("../vakt.mjs");
  const env = { GITHUB_REPOSITORY: "a/b", GITHUB_TOKEN: "t", MEJL_TIMMAR: "9-17" };
  const now = new Date("2026-12-09T10:37:00Z");
  // 11:37 in Sweden: the run at 11:13 is still allowed to be going, so 10:13 and 09:13.
  assert.deepEqual(expectedSlots(now).map((d) => d.toISOString()), ["2026-12-09T09:13:00.000Z", "2026-12-09T08:13:00.000Z"]);
  let asked = "";
  const sent = [];
  const send = async (o) => sent.push(o);
  const fetchFor = (runs) => async (url) => ((asked = url), { ok: true, json: async () => ({ workflow_runs: runs }) });
  const look = (runs) => watch({ env, now, fetchImpl: fetchFor(runs), send, log: () => {} });
  const failed = { status: "completed", conclusion: "failure" };
  assert.deepEqual(await look([failed, { status: "completed", conclusion: "success" }]), { ok: true, startade: 2, lyckade: 1 });
  assert.match(asked, /event=workflow_dispatch&created=%3E%3D2026-12-09T08:08:00.000Z/);
  assert.equal(sent.length, 0);
  assert.deepEqual(await look([]), { ok: false, startade: 0, lyckade: 0 });
  assert.match(sent[0].amne, /utlösaren har slutat/);
  assert.match(sent[0].rader.join("\n"), /GITHUB_TOKEN i Cloudflare/);
  assert.deepEqual(await look([failed, failed]), { ok: false, startade: 2, lyckade: 0 });
  assert.match(sent[1].amne, /har misslyckats/);
  assert.match(sent[1].rader.join("\n"), /Några mejl, eller alla, kan sakna utkast/);
});
