/*
  Vilken AI-tjänst som skriver utkasten (MEJL_AI):
  - claude   Anthropic (standard). Nyckel: ANTHROPIC_API_KEY.
  - openai   OpenAI. Nyckel: OPENAI_API_KEY. Modellen måste väljas med MEJL_MODELL.
  - mistral  Mistral, franskt företag med servrar i EU. Nyckel: MISTRAL_API_KEY.

  Modellerna (lika för alla tjänster):
  - MEJL_MODELL           skriver utkast, lär sig och skriver veckorapporten (CLAUDE_MODEL fungerar också)
  - MEJL_SORTERA_MODELL   den billiga sorteringen innan utkastet, "av" stänger av den
  - MEJL_BEDOM_MODELL     domaren i provbänken, "av" stänger av den

  OpenAI och Mistral nås med samma gränssnitt som Anthropics klient (beta.messages.create och
  models.retrieve): anropet görs om till deras format och svaret tillbaka. Så resten av agenten
  är lika för alla tre. Det som skiljer:
  - Bara Claude har reserv när modellen avböjer, och cachning av underlaget som styrs här.
  - Mistral tar inte emot PDF-bilagor på det här sättet. Agenten får då veta att bilagan finns
    men inte kan läsas.
  - Priset i veckorapporten finns bara för Claude (lib/priser.js). Övriga visas som "utan pris".

  Byte av tjänst ändrar svaren. Kör provbänken före och efter.
*/
import Anthropic from "@anthropic-ai/sdk";

export const SERVICES = {
  claude: { namn: "Claude", nyckel: "ANTHROPIC_API_KEY", modell: "claude-sonnet-5-6", sortera: "claude-haiku-5-5" },
  openai: { namn: "OpenAI", nyckel: "OPENAI_API_KEY", modell: "", sortera: "", url: "https://api.openai.com/v1" },
  mistral: { namn: "Mistral", nyckel: "MISTRAL_API_KEY", modell: "mistral-large-latest", sortera: "mistral-small-latest", url: "https://api.mistral.ai/v1" },
};

/** Which AI service the environment chose. */
export function service(env = process.env) {
  const v = (env.MEJL_AI || "claude").trim().toLowerCase();
  const key = { claude: "claude", anthropic: "claude", openai: "openai", mistral: "mistral" }[v];
  if (!key) throw new Error(`MEJL_AI kan vara claude, openai eller mistral, inte ${v}`);
  return key;
}

export const aiKeyName = (env = process.env) => SERVICES[service(env)].nyckel;
export const aiName = (env = process.env) => SERVICES[service(env)].namn;

/**
  The models to use: main (drafts, lessons, report), sort (the cheap first look, "" when off)
  and judge (the eval bench, "" when off).
*/
export function models(env = process.env) {
  const s = SERVICES[service(env)];
  const main = env.MEJL_MODELL || env.CLAUDE_MODEL || s.modell;
  if (!main) throw new Error(`MEJL_MODELL saknas: välj vilken ${s.namn}-modell som ska skriva utkasten`);
  const off = (v) => (v || "").trim().toLowerCase() === "av";
  return {
    main,
    sort: off(env.MEJL_SORTERA_MODELL) ? "" : env.MEJL_SORTERA_MODELL || s.sortera || main,
    judge: off(env.MEJL_BEDOM_MODELL) ? "" : env.MEJL_BEDOM_MODELL || main,
  };
}

/** The client for the chosen service. All three answer beta.messages.create and models.retrieve. */
export function makeAi(env = process.env, { fetchImpl } = {}) {
  const name = service(env);
  const s = SERVICES[name];
  const key = env[s.nyckel];
  if (!key) throw new Error(`${s.nyckel} saknas`);
  if (name === "claude") return new Anthropic({ apiKey: key });
  return chatCompatible({ name, url: env.MEJL_AI_URL || s.url, key, fetchImpl });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The system prompt as one text: Claude's blocks joined. */
const systemText = (system) => (Array.isArray(system) ? system.map((b) => b.text ?? "").join("\n\n") : String(system ?? ""));

/** Claude's content blocks as chat content parts. What the service cannot take becomes a note. */
export function toParts(content, name) {
  if (typeof content === "string") return content;
  const parts = [];
  for (const b of content) {
    if (b.type === "text") parts.push({ type: "text", text: b.text });
    else if (b.type === "image") parts.push({ type: "image_url", image_url: { url: `data:${b.source.media_type};base64,${b.source.data}` } });
    else if (b.type === "document" && name === "openai") parts.push({ type: "file", file: { filename: b.title || "bilaga.pdf", file_data: `data:${b.source.media_type};base64,${b.source.data}` } });
    else if (b.type === "document") parts.push({ type: "text", text: `(Bilagan ${b.title || "PDF"} kan inte läsas av den här AI-tjänsten. Skriv [[FRÅGA: ...]] om svaret beror på den.)` });
  }
  return parts;
}

/**
  OpenAI and Mistral through their chat completions endpoint, with the answer held to the
  JSON schema. The request and the answer are reshaped to and from Anthropic's format.
*/
export function chatCompatible({ name, url, key, fetchImpl = fetch, retries = 2 }) {
  const label = SERVICES[name]?.namn ?? name;
  async function call(path, init) {
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetchImpl(`${url}${path}`, { ...init, headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" } });
        if (res.ok) return await res.json();
      } catch {
        // No contact, or cut off on the way. The parser's own message may quote the answer.
        if (attempt < retries) {
          await sleep(1000 * 2 ** attempt);
          continue;
        }
        throw Object.assign(new Error(`${label}: ingen kontakt`), { avbrott: true });
      }
      // Busy or a passing fault: wait and try again, like Anthropic's client does.
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      const data = await res.json().catch(() => ({}));
      // The service's own message only: it never contains the mail we sent.
      const e = new Error(`${label}: ${data.error?.message || data.message || `HTTP ${res.status}`}`);
      e.status = res.status;
      throw e;
    }
  }
  return {
    tjanst: name,
    models: {
      async retrieve(model) {
        return call(`/models/${encodeURIComponent(model)}`, { method: "GET" });
      },
    },
    beta: {
      messages: {
        async create(req) {
          const schema = req.output_config?.format?.schema;
          const body = {
            model: req.model,
            messages: [
              { role: "system", content: systemText(req.system) },
              ...req.messages.map((m) => ({ role: m.role, content: toParts(m.content, name) })),
            ],
            ...(name === "openai" ? { max_completion_tokens: req.max_tokens } : { max_tokens: req.max_tokens }),
            ...(schema ? { response_format: { type: "json_schema", json_schema: { name: "svar", schema, strict: true } } } : {}),
          };
          const data = await call("/chat/completions", { method: "POST", body: JSON.stringify(body) });
          const choice = data.choices?.[0] ?? {};
          const msg = choice.message ?? {};
          const text = typeof msg.content === "string" ? msg.content : (msg.content ?? []).map((p) => p.text ?? "").join("");
          const cached = data.usage?.prompt_tokens_details?.cached_tokens ?? 0;
          return {
            model: data.model || req.model,
            stop_reason: msg.refusal ? "refusal" : choice.finish_reason === "length" ? "max_tokens" : "end_turn",
            content: [{ type: "text", text }],
            // Counted like Claude's: input without the cached part, which is counted on its own.
            usage: { input_tokens: (data.usage?.prompt_tokens ?? 0) - cached, output_tokens: data.usage?.completion_tokens ?? 0, cache_read_input_tokens: cached },
          };
        },
      },
    },
  };
}

/** Embeddings for meaning search from OpenAI or Mistral. */
export function chatEmbeddings({ name, url, key, model, fetchImpl = fetch }) {
  return async function embed(texts) {
    const res = await fetchImpl(`${url}/embeddings`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, input: texts }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`${SERVICES[name].namn}: ${data.error?.message || data.message || `HTTP ${res.status}`}`);
    return data.data.map((d) => d.embedding);
  };
}
