#!/usr/bin/env node
/*
  Lägger in secrets och variabler i GitHub åt dig, i stället för att klistra in dem för hand.
  Körs på din egen dator i det här repot, med GitHubs kommandoverktyg inloggat (gh auth login):

    node uppsattning.mjs

  Frågar efter ett värde i taget. Lösenord och nycklar syns inte när du skriver, skrivs aldrig
  till någon fil och skickas bara till GitHub. Tom rad hoppar över ett värde (det som redan
  finns i GitHub ändras inte).
*/
import { spawnSync } from "node:child_process";
import readline from "node:readline";

const SECRETS = [
  ["MEJL_IMAP_HOST", "IMAP-servern, till exempel mail.er-doman.se", false],
  ["MEJL_IMAP_USER", "Brevlådans adress", false],
  ["MEJL_IMAP_PASSWORD", "Brevlådans lösenord", true],
  ["MEJL_D1_DATABASE_ID", "D1-databasens id (Cloudflare, D1, databasen)", false],
  ["MEJL_CLOUDFLARE_API_TOKEN", "Cloudflare-nyckeln med bara D1: Edit", true],
  ["CLOUDFLARE_ACCOUNT_ID", "Cloudflare-kontots id (Account home)", false],
  ["ANTHROPIC_API_KEY", "Nyckeln från console.anthropic.com", true],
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
}

async function main() {
  gh(["auth", "status"]);
  console.log("Secrets (lösenord och nycklar syns inte när du skriver):");
  for (const [name, help, hidden] of SECRETS) {
    const value = await ask(`${name} (${help})`, hidden);
    if (!value) continue;
    gh(["secret", "set", name], value);
    console.log(`  ✓ ${name}`);
  }
  console.log("\nVariabler:");
  for (const [name, help] of VARIABLES) {
    const value = await ask(`${name} (${help})`, false);
    if (!value) continue;
    gh(["variable", "set", name, "--body", value]);
    console.log(`  ✓ ${name}`);
  }
  console.log("\nKlart. Kör nu Actions, Mejlagenten, Run workflow, läge kontroll.");
}

main().catch((e) => {
  console.error(`Stannade: ${e.message}`);
  process.exit(1);
});
