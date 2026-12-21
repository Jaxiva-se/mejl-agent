import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { getState, open, setState } from "../lib/db.js";
import { remind, swedishTime } from "../rapport.mjs";

test("veckorapporten läggs i inkorgen igen på onsdag om ingen svarat, en gång", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "paminnelse-"));
  const env = { MEJL_DB: path.join(dir, "a.sqlite"), MEJL_IMAP_USER: "info@example.se" };
  const db = await open(env);
  const id = "rapport-2026-W50-1@mejlagenten";
  await setState(db, "rapport:senaste", id);
  await setState(db, `rapport:${id}`, JSON.stringify({ vecka: "2026-W50", forslag: [{ nr: 1, regel: "x" }], besvarad: false, skapad: "2026-12-07T06:23:00Z", text: "VECKANS SIFFROR\\n1. x" }));
  const appended = [];
  const append = async (raw) => appended.push(String(raw));
  const log = () => {};
  assert.deepEqual(swedishTime(new Date("2026-12-09T08:13:00Z")), { dag: 3, timme: 9 });
  // Tuesday: too early.
  assert.equal(await remind({ db, env, now: new Date("2026-12-08T10:13:00Z"), append, log }), false);
  // Wednesday 09:13 Swedish time.
  assert.equal(await remind({ db, env, now: new Date("2026-12-09T08:13:00Z"), append, log }), true);
  assert.match(appended[0], /Subject: =?.*P/);
  assert.match(appended[0], /Auto-Submitted: auto-generated/);
  // Only once.
  assert.equal(await remind({ db, env, now: new Date("2026-12-10T08:13:00Z"), append, log }), false);
  const orig = JSON.parse(await getState(db, `rapport:${id}`));
  const copy = JSON.parse(await getState(db, `rapport:${orig.paminnelse_id}`));
  assert.equal(copy.huvud, id);
  assert.deepEqual(copy.forslag, orig.forslag);
  // Answered or without proposals: no reminder.
  await setState(db, `rapport:${id}`, JSON.stringify({ ...orig, paminnelse: undefined, besvarad: true }));
  assert.equal(await remind({ db, env, now: new Date("2026-12-09T08:13:00Z"), append, log }), false);
  await setState(db, `rapport:${id}`, JSON.stringify({ ...orig, paminnelse: undefined, forslag: [] }));
  assert.equal(await remind({ db, env, now: new Date("2026-12-09T08:13:00Z"), append, log }), false);
  // Turned off.
  await setState(db, `rapport:${id}`, JSON.stringify({ ...orig, paminnelse: undefined }));
  assert.equal(await remind({ db, env: { ...env, MEJL_PAMINNELSE_DAG: "av" }, now: new Date("2026-12-09T08:13:00Z"), append, log }), false);
  await db.close();
});

test("en missad veckorapport görs av den vanliga körningen, en gång", async () => {
  const { reportDone, reportDue } = await import("../rapport.mjs");
  const db = (senast) => ({ query: async () => (senast ? [{ varde: senast }] : []) });
  const due = (senast, now) => reportDue(db(senast), new Date(now));
  // Made last Monday (14 December 2026).
  assert.equal(await due("2026-12-14T06:23:00Z", "2026-12-21T07:13:00Z"), false, "måndag 08:13: schemat kan vara försenat");
  assert.equal(await due("2026-12-14T06:23:00Z", "2026-12-21T09:13:00Z"), true);
  assert.equal(await due("2026-12-14T06:23:00Z", "2026-12-23T07:13:00Z"), true);
  assert.equal(await due("2026-12-21T06:23:00Z", "2026-12-23T07:13:00Z"), false);
  assert.equal(await due(null, "2026-12-23T07:13:00Z"), false, "aldrig gjord: agenten är nyss igång");
  assert.equal(await reportDone(db("2026-12-20T23:30:00Z"), new Date("2026-12-21T09:00:00Z")), true, "måndag i svensk tid");
});
