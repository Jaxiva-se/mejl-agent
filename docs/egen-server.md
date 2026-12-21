# Köra mejlagenten på en egen server

GitHub Actions är standard, men agenten är vanliga Node-skript och går lika bra att köra på en
egen server: en VPS hos ett svenskt eller europeiskt företag, en dator på kontoret eller ett
webbhotell med SSH och cron. Då behövs varken GitHub eller Cloudflare.

## Det som behövs

- Node 22 eller senare (`node --version`).
- En databas: MySQL, MariaDB, Postgres eller SQL Server, eller bara en fil på servern (`MEJL_DATABAS=fil`).
- En nyckel till AI-tjänsten: Claude, OpenAI eller Mistral.
- Att servern når brevlådans IMAP-server (port 993) och AI-tjänsten.

## Installera

```sh
git clone <ert repo> mejlagenten
cd mejlagenten
npm ci --omit=dev
node uppsattning.mjs --env
```

`uppsattning.mjs --env` frågar efter AI-tjänst, databas, brevlåda och nycklar och sparar dem i
`.env`, som bara ägaren kan läsa och som aldrig checkas in. Kontrollera sedan:

```sh
node --env-file=.env kontroll.mjs
node --env-file=.env importera.mjs
```

Importen läser in historiken till databasen. Den kan köras om och fortsätter där den slutade.

## Schemat (cron)

Kör `crontab -e` som den användare som äger mappen och lägg in (byt sökvägen):

```cron
CRON_TZ=Europe/Stockholm
TZ=Europe/Stockholm
# Nya mejl får utkast, varje kvart 08 till 18 på vardagar. Stannar körningen läggs ett larm i inkorgen.
*/15 8-18 * * 1-5  cd /home/mejl/mejlagenten && (flock -n -E 0 /tmp/mejlagenten.lock node --env-file=.env kor.mjs || LAGE=kor node --env-file=.env larm.mjs) >> logg.txt 2>&1
# Veckorapporten, måndag 07.23.
23 7 * * 1         cd /home/mejl/mejlagenten && (flock -w 600 /tmp/mejlagenten.lock node --env-file=.env rapport.mjs || LAGE=rapport node --env-file=.env larm.mjs) >> logg.txt 2>&1
```

- Körningarna får inte gå samtidigt mot samma brevlåda: då kan ett mejl få två utkast. `flock` ser
  till det, och hoppar över en körning om den förra inte är klar. Kör ni agenten för flera
  brevlådor på samma server: en egen låsfil för varje.
- Påminnelsen om veckorapporten (`MEJL_PAMINNELSE_DAG`) sköts av `kor.mjs` och behöver inget eget
  schema.
- Loggen visar bara antal och kategorier, aldrig mejlens innehåll. Sätt `MEJL_LARM_LANK` om
  larmet ska peka på något annat än loggen, till exempel en övervakningssida.

## Nya regler från veckorapporten

När någon svarar på veckorapporten skriver `kor.mjs` de nya reglerna i `regler.md` på servern.
På GitHub sparas de i repot automatiskt; på egen server gör ni det själva om ni vill ha dem i
repot:

```sh
git add regler.md && git commit -m "Nya regler från veckorapporten" && git push
```

## Uppdatera

```sh
git pull
npm ci --omit=dev
node --env-file=.env kontroll.mjs
```

Tabellerna uppdateras av sig själva vid nästa körning.

## Säkerhetskopior

- Med `MEJL_DATABAS=fil`: kopiera `.mejl.sqlite` regelbundet, när ingen körning pågår.
- Med MySQL, MariaDB, Postgres eller SQL Server: webbhotellets eller leverantörens säkerhetskopior räcker.
- `.env` innehåller lösenord: ta inte med den i säkerhetskopior som andra kan läsa.

## Det som bara finns på GitHub

- Utlösaren och adminsidan (`utlosare/`) är byggda för GitHub och D1. Cron ersätter dem.
- Lägena `prov`, `mappar` och `testutkast` motsvaras av
  `MEJL_DATABAS=fil MEJL_DB=/tmp/prov.sqlite node --env-file=.env importera.mjs` följt av samma
  med `kor.mjs`, `node --env-file=.env importera.mjs --bara-mappar` och
  `node --env-file=.env testutkast.mjs`.
- Provbänken: `node --env-file=.env provbank.mjs` (antal med `MEJL_PROVBANK_ANTAL`).
- Radera en person: `MEJL_RADERA=adressen node --env-file=.env radera.mjs`.
