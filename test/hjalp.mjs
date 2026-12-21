/*
  Det flödestesterna delar: en riktig IMAP-server i minnet (hoodiecrow), en SQLite-fil och en
  påhittad modell. Mapparna ligger under "INBOX." som hos cPanel (Oderland).
*/
import { createRequire } from "node:module";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ImapFlow } from "imapflow";
import { parseMail } from "../lib/text.js";

const hoodiecrow = createRequire(import.meta.url)("hoodiecrow-imap");

export const msg = (headers, body) => ({ raw: `${headers.join("\r\n")}\r\n\r\n${body}` });
export const storage = () => ({
  INBOX: {
    messages: [
      msg(["From: Anna Berg <anna@example.com>", "To: info@exempel.se", "Subject: Byta kurs", "Message-ID: <q1@example.com>", "Date: Mon, 5 Oct 2026 09:00:00 +0200"], "Hej! Kan jag byta från balett till salsa mitt i terminen?"),
      msg(["From: Bo Ek <bo@example.com>", "To: info@exempel.se", "Subject: Parkering", "Message-ID: <q2@example.com>", "Date: Tue, 6 Oct 2026 09:00:00 +0200"], "Finns det parkering vid Storgatan?"),
      msg(["From: Cia Dal <cia@example.com>", "To: info@exempel.se", "Subject: Obesvarat", "Message-ID: <q3@example.com>", "Date: Wed, 7 Oct 2026 09:00:00 +0200"], "Har ni salsa för seniorer?"),
    ],
  },
  "INBOX.": {
    separator: ".",
    folders: {
      Sent: {
        messages: [
          msg(["From: info@exempel.se", "To: anna@example.com", "Subject: Re: Byta kurs", "Message-ID: <s1@exempel.se>", "In-Reply-To: <q1@example.com>", "Date: Mon, 5 Oct 2026 11:00:00 +0200"], "Hej Anna,\n\nDet går bra att byta kurs i mån av plats. Svara med vilken kurs du vill gå.\n\nVänliga hälsningar\nExempelbolaget\n\nDen 5 okt. 2026 kl. 09:00 skrev Anna Berg <anna@example.com>:\n> Hej! Kan jag byta"),
          msg(["From: info@exempel.se", "To: bo@example.com", "Subject: Re: Parkering", "Message-ID: <s2@exempel.se>", "References: <q2@example.com>", "Date: Tue, 6 Oct 2026 11:00:00 +0200"], "Hej Bo,\n\nDet finns parkeringshus i närheten.\n\nVänliga hälsningar\nExempelbolaget"),
        ],
      },
      Drafts: {},
    },
  },
});

export async function setup(t, store = storage()) {
  const server = hoodiecrow({ plugins: ["UIDPLUS", "NAMESPACE", "ID"], storage: store });
  // Without this every command waits some 40 ms for the network stack to gather small packets.
  server.server.on("connection", (socket) => socket.setNoDelay(true));
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const dir = await mkdtemp(path.join(tmpdir(), "mejl-agent-"));
  await mkdir(path.join(dir, "kunskap"));
  await writeFile(path.join(dir, "kunskap", "verksamhet.md"), "# Exempelbolaget\nVi har kurser i dans.");
  await writeFile(path.join(dir, "regler.md"), "## Ton\n- Hälsa med Hej.");
  const env = { MEJL_IMAP_HOST: "127.0.0.1", MEJL_IMAP_PORT: String(server.server.address().port), MEJL_IMAP_USER: "testuser", MEJL_IMAP_PASSWORD: "testpass", MEJL_FRAN: "info@exempel.se", MEJL_EGNA: "info@exempel.se", MEJL_DB: path.join(dir, "test.sqlite"), MEJL_KUNSKAP: path.join(dir, "kunskap"), MEJL_REGLER: path.join(dir, "regler.md"), MEJL_MALLAR: path.join(dir, "mallar"), MEJL_SORTERA_MODELL: "av" };
  const client = new ImapFlow({ host: env.MEJL_IMAP_HOST, port: Number(env.MEJL_IMAP_PORT), secure: false, auth: { user: "testuser", pass: "testpass" }, logger: false });
  await client.connect();
  t.after(async () => {
    await client.logout().catch(() => {});
    await new Promise((ok) => server.close(ok));
    await rm(dir, { recursive: true, force: true });
  });
  return { env, client };
}

/** Which form a request asks for: a lesson or a draft. */
export const kind = (req) => {
  const p = req.output_config?.format?.schema?.properties ?? {};
  return p.lardom ? "lardom" : p.svar?.type === "array" ? "fragor" : "svar";
};

/** A stand-in for Claude that records what it was asked and answers with JSON, as structured outputs do. */
export function fakeAi(answer) {
  const calls = [];
  return {
    calls,
    beta: {
      messages: {
        async create(req) {
          calls.push(req);
          const out = typeof answer === "function" ? answer(req) : answer;
          return { stop_reason: "end_turn", content: [{ type: "thinking", thinking: "" }, { type: "text", text: JSON.stringify(out) }] };
        },
      },
    },
  };
}

export const drafts = async (client, folder = "INBOX.Drafts") => {
  const out = [];
  const lock = await client.getMailboxLock(folder);
  try {
    // The folder may already be selected on this connection: ask the server what has arrived since.
    await client.noop();
    if (client.mailbox.exists) for await (const m of client.fetch("1:*", { source: true, flags: true })) out.push({ flags: m.flags, mail: await parseMail(m.source, { mapp: folder, uid: m.uid, riktning: "ut" }), raw: m.source.toString() });
  } finally {
    lock.release();
  }
  return out;
};
