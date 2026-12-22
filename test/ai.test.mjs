import { test } from "node:test";
import assert from "node:assert/strict";
import { aiKeyName, chatCompatible, makeAi, models, service } from "../lib/ai.js";
import { askJson, takeUsage } from "../lib/claude.js";
import { embedder, vectorModel } from "../lib/vektor.js";

/** A fetch that answers from a list and remembers what it was asked. */
function fakeFetch(answers) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
    const a = answers.shift();
    return { ok: a.status === 200, status: a.status, json: async () => a.body };
  };
  fn.calls = calls;
  return fn;
}
const reply = (content, extra = {}) => ({ status: 200, body: { model: "m-1", choices: [{ finish_reason: "stop", message: { content }, ...extra }], usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 30 } } } });
const SCHEMA = { type: "object", additionalProperties: false, properties: { svar: { type: "string" } }, required: ["svar"] };

test("tjänsten och modellerna väljs med MEJL_AI och MEJL_MODELL", () => {
  assert.equal(service({}), "claude");
  assert.equal(service({ MEJL_AI: "Mistral" }), "mistral");
  assert.throws(() => service({ MEJL_AI: "gemini" }), /claude, openai eller mistral/);
  assert.equal(aiKeyName({ MEJL_AI: "openai" }), "OPENAI_API_KEY");
  assert.deepEqual(models({}), { main: "claude-sonnet-5-6", sort: "claude-haiku-5-5", judge: "claude-sonnet-5-6" });
  assert.deepEqual(models({ CLAUDE_MODEL: "claude-opus-5-5", MEJL_SORTERA_MODELL: "av", MEJL_BEDOM_MODELL: "av" }), { main: "claude-opus-5-5", sort: "", judge: "" });
  assert.deepEqual(models({ MEJL_AI: "mistral" }), { main: "mistral-large-latest", sort: "mistral-small-latest", judge: "mistral-large-latest" });
  // OpenAI has no default: the model must be chosen.
  assert.throws(() => models({ MEJL_AI: "openai" }), /MEJL_MODELL saknas/);
  assert.deepEqual(models({ MEJL_AI: "openai", MEJL_MODELL: "x" }), { main: "x", sort: "x", judge: "x" });
  assert.throws(() => makeAi({ MEJL_AI: "mistral" }), /MISTRAL_API_KEY saknas/);
  assert.equal(makeAi({ MEJL_AI: "openai", OPENAI_API_KEY: "k" }).tjanst, "openai");
});

test("OpenAI: anropet görs om till chattformat och svaret tillbaka", async () => {
  const fetchImpl = fakeFetch([reply('{"svar":"Hej"}')]);
  const ai = chatCompatible({ name: "openai", url: "https://api.x/v1", key: "k", fetchImpl });
  takeUsage();
  const content = [
    { type: "text", text: "Mejlet" },
    { type: "image", source: { type: "base64", media_type: "image/png", data: "AAA" } },
    { type: "document", title: "a.pdf", source: { type: "base64", media_type: "application/pdf", data: "BBB" } },
  ];
  const out = await askJson(ai, { model: "gpt-x", system: [{ type: "text", text: "Regler" }, { type: "text", text: "Kunskap" }], content, schema: SCHEMA, maxTokens: 500 });
  assert.deepEqual(out, { svar: "Hej" });
  const { url, init, body } = fetchImpl.calls[0];
  assert.equal(url, "https://api.x/v1/chat/completions");
  assert.equal(init.headers.Authorization, "Bearer k");
  assert.equal(body.model, "gpt-x");
  assert.equal(body.max_completion_tokens, 500);
  assert.deepEqual(body.messages[0], { role: "system", content: "Regler\n\nKunskap" });
  assert.deepEqual(body.messages[1].content.map((p) => p.type), ["text", "image_url", "file"]);
  assert.equal(body.messages[1].content[1].image_url.url, "data:image/png;base64,AAA");
  assert.deepEqual(body.response_format, { type: "json_schema", json_schema: { name: "svar", schema: SCHEMA, strict: true } });
  // Claude's own parameters never reach OpenAI.
  assert.equal(body.fallbacks, undefined);
  assert.equal(body.betas, undefined);
  assert.deepEqual(takeUsage(), { "m-1": { in: 70, ut: 20, cacheLas: 30, cacheSkriv: 0, anrop: 1 } });
});

test("Mistral: PDF blir en notis, och fel, avböjanden och för långa svar blir begripliga fel", async () => {
  const fetchImpl = fakeFetch([
    reply('{"svar":"ok"}'),
    { status: 200, body: { choices: [{ finish_reason: "stop", message: { content: null, refusal: "nej" } }] } },
    { status: 200, body: { choices: [{ finish_reason: "length", message: { content: '{"sv' } }] } },
    { status: 401, body: { message: "Unauthorized" } },
  ]);
  const ai = chatCompatible({ name: "mistral", url: "https://m/v1", key: "k", fetchImpl });
  const content = [{ type: "document", title: "kvitto.pdf", source: { type: "base64", media_type: "application/pdf", data: "B" } }];
  await askJson(ai, { model: "mistral-large-latest", system: "S", content, schema: SCHEMA });
  const body = fetchImpl.calls[0].body;
  assert.equal(body.max_tokens, 16000);
  assert.match(body.messages[1].content[0].text, /kvitto\.pdf kan inte läsas/);
  await assert.rejects(askJson(ai, { model: "m", system: "S", content: "x", schema: SCHEMA }), /avböjde/);
  await assert.rejects(askJson(ai, { model: "m", system: "S", content: "x", schema: SCHEMA }), /för långt/);
  await assert.rejects(ai.models.retrieve("m"), (e) => e.status === 401 && /Mistral: Unauthorized/.test(e.message));
});

test("upptaget eller serverfel prövas igen innan det blir ett fel", async () => {
  const fetchImpl = fakeFetch([{ status: 429, body: {} }, { status: 503, body: {} }, reply('{"svar":"till slut"}')]);
  const ai = chatCompatible({ name: "openai", url: "u", key: "k", fetchImpl });
  const realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => realTimeout(fn, 0);
  try {
    assert.deepEqual(await askJson(ai, { model: "m", system: "S", content: "x", schema: SCHEMA }), { svar: "till slut" });
  } finally {
    globalThis.setTimeout = realTimeout;
  }
  assert.equal(fetchImpl.calls.length, 3);
});

test("sökningen på innebörd kan använda Cloudflare, OpenAI eller Mistral", async () => {
  assert.equal(vectorModel({}), "");
  assert.equal(vectorModel({ MEJL_VEKTOR: "på" }), "@cf/baai/bge-m3");
  assert.equal(vectorModel({ MEJL_VEKTOR: "mistral" }), "mistral-embed");
  assert.throws(() => vectorModel({ MEJL_VEKTOR: "ja" }), /på, cloudflare, openai, mistral/);
  assert.throws(() => embedder({ MEJL_VEKTOR: "openai" }), /OPENAI_API_KEY behövs/);
  const fetchImpl = fakeFetch([{ status: 200, body: { data: [{ embedding: [1, 2] }, { embedding: [3, 4] }] } }]);
  const e = embedder({ MEJL_VEKTOR: "openai", OPENAI_API_KEY: "k" }, { fetchImpl });
  assert.equal(e.modell, "text-embedding-3-small");
  assert.deepEqual(await e.embed(["a", "b"]), [[1, 2], [3, 4]]);
  assert.equal(fetchImpl.calls[0].url, "https://api.openai.com/v1/embeddings");
  assert.deepEqual(fetchImpl.calls[0].body, { model: "text-embedding-3-small", input: ["a", "b"] });
});

test("byts modellen för innebörd tas de gamla vektorerna bort", async () => {
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const { open } = await import("../lib/db.js");
  const { checkModel } = await import("../lib/vektor.js");
  const db = await open({ MEJL_DB: path.join(await mkdtemp(path.join(tmpdir(), "ai-")), "a.sqlite") });
  assert.equal(await checkModel(db, "a"), false);
  await db.query(`INSERT INTO vektor (id, v) VALUES (1, 'x')`);
  assert.equal(await checkModel(db, "a"), false);
  assert.equal((await db.query(`SELECT COUNT(*) AS n FROM vektor`))[0].n, 1);
  assert.equal(await checkModel(db, "b"), true);
  assert.equal((await db.query(`SELECT COUNT(*) AS n FROM vektor`))[0].n, 0);
  await db.close();
});

test("ett svar som inte följer formatet provas en gång till, sedan ett begripligt fel", async () => {
  const { askJson } = await import("../lib/claude.js");
  const make = (stops) => { let n = 0; return { get n() { return n; }, beta: { messages: { create: async () => ({ stop_reason: stops[n++], content: [{ type: "text", text: '{"a":1}' }] }) } } }; };
  const ask = (client) => askJson(client, { model: "claude-sonnet-5-6", system: "s", content: "c", schema: {} });
  assert.deepEqual(await ask(make(["schema_enforcement_failed", "end_turn"])), { a: 1 });
  const bad = make(["schema_enforcement_failed", "schema_enforcement_failed"]);
  await assert.rejects(ask(bad), /följde inte formatet/);
  assert.equal(bad.n, 2);
});

test("ingen kontakt med OpenAI eller Mistral är ett avbrott, inte mejlets fel", async () => {
  const { serviceFault } = await import("../kor.mjs");
  const { chatCompatible } = await import("../lib/ai.js");
  let n = 0;
  const ai = chatCompatible({ name: "mistral", url: "http://x", key: "k", retries: 0, fetchImpl: async () => { n++; throw new TypeError("fetch failed"); } });
  await assert.rejects(ai.models.retrieve("m"), (e) => serviceFault(e) === "avbrott" && /ingen kontakt/.test(e.message));
  assert.equal(n, 1);
});
