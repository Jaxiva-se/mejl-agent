#!/usr/bin/env node
/*
  Lägger in secrets och variabler åt dig, i stället för att klistra in dem för hand.

    node uppsattning.mjs          till GitHub (GitHubs kommandoverktyg inloggat: gh auth login)
    node uppsattning.mjs --env    till filen .env, för egen server (docs/egen-server.md)

  Frågar först vilken AI-tjänst och vilken databas, sedan efter ett värde i taget. Lösenord och
  nycklar syns inte när du skriver och skickas bara till GitHub (eller .env, som aldrig checkas
  in). Tom rad hoppar över ett värde (det som redan finns ändras inte).
*/
import { spawnSync } from "node:child_process";
import { chmod, readFile, writeFile } from "node:fs/promises";
import readline from "node:readline";

const AI = {
  claude: [["ANTHROPIC_API_KEY", "Nyckeln från console.anthropic.com", true]],
  openai: [["OPENAI_API_KEY", "Nyckeln från platform.openai.com", true]],
  mistral: [["MISTRAL_API_KEY", "Nyckeln från console.mistral.ai", true]],
};
const DATABASES = {
  d1: [
    ["MEJL_D1_DATABASE_ID", "D1-databasens id (Cloudflare, D1, databasen)", false],
    ["MEJL_CLOUDFLARE_API_TOKEN", "Cloudflare-nyckeln med bara D1: Edit", true, "CLOUDFLARE_API_TOKEN"],
    ["CLOUDFLARE_ACCOUNT_ID", "Cloudflare-kontots id (Account home)", false],
  ],
  mysql: [["MEJL_DATABAS_URL", "mysql://användare:lösenord@server:3306/databas", true]],
  postgres: [["MEJL_DATABAS_URL", "postgres://användare:lösenord@server:5432/databas", true]],
  sqlserver: [["MEJL_DATABAS_URL", "sqlserver://användare:lösenord@server:1433/databas", true]],
  fil: [],
};
const MAILBOX = [
  ["MEJL_IMAP_HOST", "IMAP-servern, till exempel mail.er-doman.se", false],
  ["MEJL_IMAP_USER", "Brevlådans adress", false],
  ["MEJL_IMAP_PASSWORD", "Brevlådans lösenord", true],
];
const VARIABLES = [
  ["MEJL_FRAN", "Avsändaren kunden ser, till exempel Företaget <info@er-doman.se>"],
  ["MEJL_UTESLUT", "Mappar som aldrig läses, kommaseparerade (kör läget mappar först om du är osäker)"],
];
function ask(question, hidden) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      // Print the question, then nothing of what is typed.
      rl._writeToOutput = (s) => (s.includes(question) ? process.stdout.write(s) : null);
    }
    rl.question(`${question}: `, (answer) => {
      rl.close();
      if (hidden) process.stdout.write("\n");
      resolve(answer.trim());
    });
  });
}

function gh(args, input) {
  const r = spawnSync("gh", args, { input, encoding: "utf8" });
  if (r.error) throw new Error("Hittar inte gh. Installera GitHub CLI och kör gh auth login.");
  if (r.status !== 0) throw new Error((r.stderr || "").trim() || `gh ${args[0]} misslyckades`);
  return r.stdout ?? "";
}

/** The value a variable has now, or "". */
async function current(name, toEnv) {
  if (!toEnv) return (JSON.parse(gh(["variable", "list", "--json", "name,value"]) || "[]").find((v) => v.name === name)?.value ?? "").trim();
  const line = (await readFile(".env", "utf8").catch(() => "")).split("\n").find((l) => l.startsWith(`${name}=`));
  return (line ?? "").slice(name.length + 1).replace(/^(['"`])(.*)\1$/, "$2").trim();
}

/** Removes variables, those that exist. */
async function forget(names, toEnv) {
  if (toEnv) {
    const old = await readFile(".env", "utf8").catch(() => "");
    if (old) await writeFile(".env", old.split("\n").filter((l) => !names.includes(l.split("=")[0])).join("\n"), { mode: 0o600 });
    return;
  }
  const have = JSON.parse(gh(["variable", "list", "--json", "name"]) || "[]").map((v) => v.name);
  for (const n of names) if (have.includes(n)) gh(["variable", "delete", n]);
}

async function choose(question, options, fallback) {
  for (;;) {
    const v = ((await ask(`${question} (${options.join(", ")}; tomt är ${fallback})`, false)) || fallback).toLowerCase();
    const key = v === "mariadb" ? "mysql" : v;
    if (options.includes(v)) return key;
    console.log(`  Välj ett av: ${options.join(", ")}`);
  }
}

/** Sets KEY=value lines in .env, keeping the other lines. */
async function writeEnv(values) {
  const old = await readFile(".env", "utf8").catch(() => "");
  const lines = old.split("\n").filter((l) => l && !Object.hasOwn(values, l.split("=")[0]));
  // Single quotes keep a password exactly as typed; Node reads them without escapes.
  const quote = (v) => (!v.includes("'") ? `'${v}'` : !v.includes('"') ? `"${v}"` : `\`${v}\``);
  for (const [k, v] of Object.entries(values)) lines.push(`${k}=${quote(v)}`);
  await writeFile(".env", lines.join("\n") + "\n", { mode: 0o600 });
  await chmod(".env", 0o600);
}

async function main() {
  const toEnv = process.argv.includes("--env");
  if (!toEnv) gh(["auth", "status"]);
  const ai = await choose("AI-tjänst", ["claude", "openai", "mistral"], "claude");
  const db = await choose("Databas", toEnv ? ["d1", "mysql", "mariadb", "postgres", "sqlserver", "fil"] : ["d1", "mysql", "mariadb", "postgres", "sqlserver"], "d1");
  // Always written, also the standard choices: otherwise an earlier choice would stay.
  const variables = { MEJL_AI: ai, MEJL_DATABAS: db };
  // Models belong to one service: with another one, the old names would stop every run.
  const before = await current("MEJL_AI", toEnv);
  if ((before || "claude") !== ai) {
    await forget(["MEJL_MODELL", "MEJL_SORTERA_MODELL", "MEJL_BEDOM_MODELL", "CLAUDE_MODEL"], toEnv);
    console.log("  Modellvalen för den förra AI-tjänsten är borttagna.");
  }
  if (ai !== "claude") variables.MEJL_MODELL = await ask(`MEJL_MODELL (vilken ${ai}-modell som skriver utkasten${ai === "mistral" ? ", tomt är mistral-large-latest" : ""})`, false);
  const envValues = {};

  console.log("\nSecrets (lösenord och nycklar syns inte när du skriver):");
  for (const [name, help, hidden, envName] of [...MAILBOX, ...AI[ai], ...DATABASES[db]]) {
    const value = await ask(`${name} (${help})`, hidden);
    if (!value) continue;
    // On GitHub the workflow hands MEJL_CLOUDFLARE_API_TOKEN over under the name the code reads.
    if (toEnv) envValues[envName ?? name] = value;
    else gh(["secret", "set", name], value);
    console.log(`  ✓ ${name}`);
  }
  console.log("\nVariabler:");
  for (const [name, help] of VARIABLES) variables[name] = await ask(`${name} (${help})`, false);
  for (const [name, value] of Object.entries(variables)) {
    if (!value) continue;
    if (toEnv) envValues[name] = value;
    else gh(["variable", "set", name, "--body", value]);
    console.log(`  ✓ ${name}`);
  }
  if (toEnv) {
    await writeEnv(envValues);
    console.log("\nKlart, sparat i .env. Kör nu: node --env-file=.env kontroll.mjs");
  } else {
    console.log("\nKlart. Kör nu Actions, Mejlagenten, Run workflow, läge kontroll.");
  }
}

main().catch((e) => {
  console.error(`Stannade: ${e.message}`);
  process.exit(1);
});
