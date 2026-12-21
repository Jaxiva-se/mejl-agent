/*
  Priser per miljon tokens i dollar, för den uppskattade kostnaden i veckorapporten. Kontrollera
  mot Anthropics prislista när modell byts. Okänd modell räknas inte.
  Cacheskrivning kostar 1,25 gånger vanlig input.
*/
export const PRISER = {
  "claude-sonnet-5-5": { in: 2, ut: 10, cacheLas: 0.1 },
  "claude-sonnet-5-6": { in: 2, ut: 10, cacheLas: 0.1 },
  "claude-haiku-5-5": { in: 0.1, ut: 0.5, cacheLas: 0.01 },
  "claude-opus-5-5": { in: 4, ut: 20, cacheLas: 0.2 },
  "claude-opus-5-6": { in: 4, ut: 20, cacheLas: 0.2 },
};

/** Estimated cost in dollars for { modell: { in, ut, cacheLas, cacheSkriv } }, and models without a price. */
export function cost(usage) {
  let total = 0;
  const unknown = [];
  for (const [modell, u] of Object.entries(usage)) {
    const p = PRISER[modell] ?? PRISER[Object.keys(PRISER).find((k) => modell.startsWith(k))];
    if (!p) {
      unknown.push(modell);
      continue;
    }
    total += ((u.in ?? 0) * p.in + (u.ut ?? 0) * p.ut + (u.cacheLas ?? 0) * p.cacheLas + (u.cacheSkriv ?? 0) * p.in * 1.25) / 1e6;
  }
  return { dollar: Math.round(total * 100) / 100, unknown };
}
