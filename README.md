# Mejlagenten

Läser nya mejl i en brevlåda och lägger ett utkast till svar i en utkastmapp, i samma tråd.
En människa läser, ändrar och skickar. Agenten kan inte skicka mejl: här finns ingen SMTP.

Den lär sig av två saker: tidigare svar i brevlådan, och skillnaden mellan sina utkast och det
som faktiskt skickades. Varje måndag lägger den en veckorapport i inkorgen med förslag på nya
regler, och svaret på rapporten blir regler automatiskt.

Byggd för en IMAP-brevlåda hos Oderland (cPanel), med arkivet i Cloudflare D1 inom EU och
körningarna i GitHub Actions. Utkasten skrivs av Claude (Anthropic). Allt det går att byta:

| Del | Val |
|---|---|
| AI-tjänst (`MEJL_AI`) | `claude` (standard), `openai` eller `mistral` (franskt, servrar i EU) |
| Databas (`MEJL_DATABAS`) | Cloudflare D1 (standard), MySQL, MariaDB, Postgres, Microsoft SQL Server, eller en fil på egen server |
| Var den körs | GitHub Actions, eller en egen server med cron (`docs/egen-server.md`) |

Se [Välja AI-tjänst och databas](#välja-ai-tjänst-och-databas).

**Snabbast:** öppna repot i Claude Code eller Codex och skriv "sätt upp mejlagenten". Skillen i
`.claude/skills/mejl-agent/SKILL.md` leder dig genom stegen nedan.

## Så går det till

1. **Import** (läget `importera`, en gång): alla mappar med mejl läses in i arkivet, utom utkast,
   papperskorg, skräppost, mappar som heter Privat och de du listar i `MEJL_UTESLUT`. Ett svar
   paras ihop med sin fråga via tråden. Saknas frågan används kundens mejl som det står citerat
   i svaret.
2. **Körning** (läget `kor`, en gång i timmen 09 till 17 när `MEJL_AGENT` är `true`):
   - Nya mejl i skickat läses in, och varje svar jämförs med agentens utkast (lärandet). Svar på
     mejl i en utesluten mapp läses inte in.
   - Nya mejl i inkorgen sparas. Nyhetsbrev, autosvar, studsar, besvarade mejl och trådar som
     är flaggade i inkorgen hoppas över.
   - En liten, billig modell (Claude Haiku) sorterar bort det som inte väntar på svar. Den märker
     också ut känsliga mejl (lön, ansökningar, myndigheter): de får utkast men sparas inte i arkivet. Den kan missa något, och importen av gamla mejl
     sorteras inte: lägg sådant i en mapp i `MEJL_UTESLUT`.
   - De mest lika frågorna som ni svarat på förut hämtas ur arkivet, och tidigare mejl i samma
     tråd.
   - Claude får frågan med bifogade bilder och PDF:er, tråden, de tidigare svaren, kunskapen,
     mallarna och reglerna, och skriver ett utkast. Personnummer, telefonnummer, kort- och
     kontonummer och e-postadresser maskeras först.
   - Går ett mejl inte att behandla provas det igen i nästa körning, högst tre gånger. Svarar
     AI-tjänsten inte alls stannar körningen, och nästa fortsätter med samma mejl.
   - Utkastet läggs i utkastmappen med kundens mejl citerat under.
3. **Veckorapport** (måndag 06:23 UTC): siffror, träffsäkerhet (andel utkast som skickades
   nästan som de var, med veckorna innan), uppskattad kostnad, vanligaste ämnen, vad agenten
   lärt sig och numrerade förslag på regler. Svarar man från brevlådan med numren
   läggs de in i `regler.md` vid nästa körning, och filen sparas i repot.

Det agenten inte vet frågar den om. Frågorna står numrerade i en ruta överst i utkastet
("INNAN DU SKICKAR"), och svaret till kunden står färdigt under. Svara i texten och ta bort hela
rutan innan du skickar. Står en fråga ändå inne i en mening syns `[[se fråga 1]]` där svaret ska in.

När du har skickat läser agenten vad du svarade på frågorna. Svar som gäller alla kunder, som ett
pris eller hur något går till, läggs sist i `regler.md` under "Svar på agentens frågor", så att
agenten inte frågar igen. Svar som bara gäller en kund, ett visst datum eller den här terminen
sparas inte. Era egna regler går före de sparade svaren. Veckorapporten listar det som sparats:
stämmer något inte, ändra eller ta bort raden.

## Vad agenten vet

- **Kunskapen:** Markdown-filerna i `kunskap/` (se `kunskap/README.md`).
- **Förmågekartan:** `kunskap/tjanst.md`, vad kunden kan göra i er tjänst, skapad ur koden.
- **Reglerna:** `regler.md`, det som inte står någon annanstans. Går före allt annat.
- **Mallar:** färdiga svar per ämne i `mallar/` (se `mallar/README.md`).
- **Webbplatsen:** sidorna i `kallor.txt` hämtas vid varje körning, så att till exempel en
  kurslista eller prislista alltid är aktuell. Bäst är `llms.txt` eller sidor som Markdown.
- **Tidigare svar** ur arkivet.

## Signaturen

Ett utkast som läggs direkt i brevlådan får ingen signatur av e-postprogrammet. Skriv därför
signaturen i `signatur.txt` i repots rot, som vanlig text. Den läggs under varje utkast, före
kundens citerade mejl. Finns ingen fil blir det ingen signatur.

## Var mejlen finns

Mejlen innehåller personuppgifter och ligger i databasen (standard en Cloudflare D1-databas
inom EU), aldrig i repot. Loggarna visar bara antal och kategorier. Mejlens text, och bifogade
bilder och PDF:er, skickas till den valda AI-tjänsten (standard Anthropic) när ett utkast skrivs, med personnummer, telefonnummer, kort- och
kontonummer och e-postadresser maskerade (`lib/maska.js`). I bilder maskeras ingenting.
Namn på kunden och det som står i mejlens text i övrigt maskeras inte.
Veckorapporten skickar bara lärdomarna, som är allmänt formulerade.

Arkivet rensas en gång om dagen: mejl äldre än `MEJL_SPARA_DAGAR` (730 dagar, två år) tas bort,
med utkast och lärdomar från samma tid.

**Det ni behöver ha på plats som personuppgiftsansvariga:** personuppgiftsbiträdesavtal med
AI-tjänsten, databasens leverantör och GitHub, en rad om agenten i er registerförteckning, och
besked i integritetspolicyn om att mejl behandlas med AI. Kontrollera i avtalen var uppgifterna
behandlas och hur länge AI-tjänsten sparar dem.

**Radera en person:** lägg adressen i secret `MEJL_RADERA`, kör läget `radera` och ta bort
secreten. Mejl från och till adressen tas bort ur arkivet, med svar, utkast och lärdomar. Ta
bort mejlen i brevlådan också. Skriver personen från en annan adress, eller nämns i någon annans
mejl, hittas det inte.

## Sätta upp, steg för steg

1. **Skapa ert repo** från den här mallen (Use this template). Gör det privat.

   **Snabbare:** gör steg 2 till 4, och kör sedan `node uppsattning.mjs` på din dator i ert repo
   (med GitHub CLI inloggat). Det frågar efter ett värde i taget och lägger in secrets och
   variabler åt dig. Kör sedan läget `kontroll`.
2. **Cloudflare D1:** skapa en databas inom EU, i Cloudflare under Storage & databases, D1,
   Create, med Location: EU. Eller:

   ```sh
   npx wrangler d1 create mejl-agent --jurisdiction eu
   ```

   Skapa en API-nyckel med bara rättigheten Account, D1, Edit (Manage Account, API Tokens).
3. **Anthropic:** en API-nyckel från console.anthropic.com.
4. **Brevlådan:** IMAP-servern står i cPanel hos Oderland under E-postkonton, Anslut enheter.
   Vanligtvis `mail.er-doman.se`, port 993.
5. **Secrets** (Settings, Secrets and variables, Actions, fliken Secrets):

   | Secret | Värde |
   |---|---|
   | `MEJL_IMAP_HOST` | IMAP-servern |
   | `MEJL_IMAP_USER` | brevlådans adress |
   | `MEJL_IMAP_PASSWORD` | brevlådans lösenord |
   | `MEJL_D1_DATABASE_ID` | databasens id |
   | `MEJL_CLOUDFLARE_API_TOKEN` | nyckeln från steg 2 |
   | `CLOUDFLARE_ACCOUNT_ID` | står i Cloudflare under Account home |
   | `ANTHROPIC_API_KEY` | nyckeln från steg 3 |

6. **Variabler** (samma ställe, fliken Variables, inte Secrets):

   | Variabel | Värde |
   |---|---|
   | `MEJL_FRAN` | avsändaren kunden ser, till exempel `Företaget <info@er-doman.se>` |
   | `MEJL_UTESLUT` | sätts i steg 7 |

   Skriv också signaturen i `signatur.txt` (se Signaturen nedan).

7. **Välj mappar:** kör Actions, Mejlagenten, Run workflow, läge `mappar`. Det läser inga mejl,
   bara mappnamn och antal. Lägg mappar med löner, ansökningar, avtal, personal och annat
   känsligt i `MEJL_UTESLUT`, kommaseparerade. Allt i arkivet kan bli underlag till modellen.
8. **Fyll i kunskapen** i `kunskap/verksamhet.md`, och gör förmågekartan `kunskap/tjanst.md`
   om ni har en tjänst eller app (skillen gör den ur koden).
9. **Prova:** skicka testmejlen i `docs/testmejl.md` och kör läget `prov`. Importen går till en
   tillfällig fil på GitHub, inte till Cloudflare, och de senaste mejlen får riktiga utkast.
10. **Importera:** läget `importera`, gärna med ett datum i fältet sedan, till exempel två år
    bakåt. Läs om D1:s gränser nedan.
11. **Startpunkt:** läget `kor` en gång. Första gången skriver den inga utkast.
12. **Möte och regler:** gå igenom `docs/fragor-till-mote.md` med den som sköter mejlen, och
    skriv `regler.md` från transkriberingen (skillen gör det).
13. **Slå på:** variabeln `MEJL_AGENT` = `true`. Stäng av genom att ta bort den.

## Lägen (Actions, Mejlagenten, Run workflow)

| Läge | Vad det gör |
|---|---|
| `kontroll` | Kontrollerar secrets, brevlådan, mapparna, databasen, AI-tjänsten, signaturen och kunskapen |
| `mappar` | Visar mappar, antal mejl och vilka som läses. Läser inga mejl |
| `prov` | Import till en tillfällig fil och utkast till de senaste mejlen. Den riktiga databasen rörs inte |
| `importera` | Läser in historiken till databasen. Kan köras om, fortsätter där den slutade |
| `kor` | En vanlig körning |
| `rapport` | Lägger veckorapporten i inkorgen nu |
| `testutkast` | Lägger ett testutkast i varje utkastmapp, så syns vilken e-postprogrammen använder |
| `provbank` | Låter agenten svara på gamla frågor ur arkivet (fältet antal, standard 100). Modellen bedömer varje utkast mot svaret som skickades: samma, frågar granskaren om det som avgör, delvis eller annat i sak. Samma frågor används varje gång, och körningen visar hur många som blev bättre och sämre. Kör före och efter en ändring i regler eller kunskap. Till sist slår modellen ihop skälen för delvis och annat till några mönster med vad som skulle hjälpa (kunskap, regel, koppling till ett annat system); mönstren visas i körningen och i nästa veckorapport. Kostar två anrop per fråga och ett för mönstren; körningen visar vad den kostade |
| `bedom` | Bedömer de sparade utkasten från senaste provbänken igen, utan nya utkast. Ett anrop per fråga |
| `radera` | Tar bort en person ur arkivet (adressen i secret `MEJL_RADERA`) |
| `monster` | Sammanfattar skälen från senaste provbänken igen, utan nya utkast. Ett anrop |

## Inställningar (variabler, alla valfria)

| Variabel | Standard | Vad den gör |
|---|---|---|
| `MEJL_AGENT` | (av) | `true` slår på schemat och veckorapporten |
| `MEJL_UTKASTMAPP` | brevlådans utkastmapp | En annan mapp för utkasten. Undvik det: Outlook och webbmejl skickar inte utkast från en vanlig mapp (se Bra att veta) |
| `MEJL_FRAN` | `MEJL_IMAP_USER` | Avsändare i utkastet |
| `MEJL_UTESLUT` | (inga) | Mappar som aldrig läses, med allt inuti |
| `MEJL_SKICKATMAPP` | hittas automatiskt | Mappen för skickat |
| `MEJL_EGNA` | (inga) | Fler egna adresser, kommaseparerade. Mejl från dem får inget utkast, utom kontaktformulär med Reply-To |
| `MEJL_MAX` | `30` | Högst så många mejl per körning |
| `MEJL_RAPPORT_SVAR` | (brevlådan) | Om svar på veckorapporten också ska gå till någon annan |
| `MEJL_AI` | `claude` | AI-tjänsten: `claude`, `openai` eller `mistral` (se nedan) |
| `MEJL_MODELL` | `claude-sonnet-5-5` | Modellen som skriver. För Mistral `mistral-large-latest`, för OpenAI måste den väljas. `CLAUDE_MODEL` fungerar också |
| `MEJL_SORTERA_MODELL` | `claude-haiku-5-5` | Modellen som sorterar bort det som inte väntar på svar. För Mistral `mistral-small-latest`, för OpenAI samma som `MEJL_MODELL`. `av` stänger av steget |
| `MEJL_DATABAS` | `d1` | Databasen: `d1`, `mysql`, `mariadb`, `postgres`, `sqlserver` eller `fil` (se nedan) |
| `MEJL_SPARA_DAGAR` | `730` | Hur länge mejlen sparas i arkivet |
| `MEJL_VEKTOR` | (av) | `på` (Cloudflare), `openai` eller `mistral` slår på sökning på innebörd (se nedan) |
| `MEJL_BEDOM_MODELL` | `MEJL_MODELL` | Modellen som bedömer utkasten i provbänken. `av` stänger av bedömningen |
| `MEJL_PROVBANK_MANADER` | `12` | Hur gamla frågor provbänken får ta |
| `MEJL_PAMINNELSE_DAG` | `3` | Veckodagen (1 måndag) då veckorapporten läggs i inkorgen igen om ingen svarat på förslagen. `av` stänger av påminnelsen |
| `MEJL_UTLOSARE` | (av) | `true` när utlösaren startar körningarna. GitHubs schema kör då bara veckorapporten |

## Bra att veta

- **D1:s gratisplan:** 100 000 skrivna och 5 miljoner lästa rader per dygn, nollställs vid
  midnatt UTC. En import skriver ungefär 4 rader per mejl, så mer än cirka 20 000 mejl tar flera
  dygn (importen fortsätter där den slutade). En vanlig körning skriver bara några rader.
  Workers Paid (5 dollar i månaden) tar bort gränsen i praktiken.
- **Oderland stänger ibland långa IMAP-sessioner.** Importen kopplar då upp igen och fortsätter.
- **Nyare Claude-modeller tar inte emot tvingade verktygsanrop** (`tool_choice`). Agenten ber om
  JSON enligt ett schema i stället (`lib/claude.js`).
- **Är `main` skyddad** mot direkta ändringar kan flödet inte spara nya regler. Ge GitHub Actions
  rätt att skriva, eller lägg in reglerna för hand från veckorapporten.
- **Låt utkasten ligga i brevlådans riktiga utkastmapp.** I en egen mapp, till exempel
  "Agentutkast", går de inte att skicka direkt från Outlook eller webbmejlen. Har brevlådan två
  utkastmappar (ofta Drafts och Utkast): kör läget `testutkast` och kontrollera att alla
  e-postprogram använder samma.
- **GitHub kör schemat oregelbundet**, ibland bara några gånger per dygn. Med `MEJL_MAX` 30
  hinner varje körning ändå med det som kommit in. Utlösaren (nedan) kör på minuten.
- **Använd en databas per brevlåda.** Bokmärkena i databasen hör till en brevlåda.

## Välja AI-tjänst och databas

**AI-tjänsten.** Sätt variabeln `MEJL_AI` och lägg nyckeln som secret:

| `MEJL_AI` | Secret | Modeller |
|---|---|---|
| `claude` (standard) | `ANTHROPIC_API_KEY` | Sonnet skriver, Haiku sorterar |
| `openai` | `OPENAI_API_KEY` | Välj med `MEJL_MODELL` (och gärna en billigare i `MEJL_SORTERA_MODELL`) |
| `mistral` | `MISTRAL_API_KEY` | `mistral-large-latest` skriver, `mistral-small-latest` sorterar |

- Mejlen skickas till den tjänst du väljer. Mistral är ett franskt företag med servrar i EU.
- Bara Claude har reserv när modellen avböjer ett mejl. Med de andra blir det ett fel för just
  det mejlet, och nästa körning försöker igen.
- Mistral kan inte läsa bifogade PDF:er på det här sättet. Agenten får veta att bilagan finns och
  skriver `[[FRÅGA: ...]]` om svaret beror på den. Bilder fungerar.
- Kostnaden i veckorapporten räknas bara för Claude. Övriga visas som tokens "utan pris".
- Byt inte tjänst utan att jämföra: kör `provbank` före och efter.
- `MEJL_AI_URL` byter adressen till tjänsten, till exempel för Azure OpenAI eller en egen proxy
  med samma gränssnitt.

**Databasen.** Allt agenten sparar (arkiv, utkast, lärdomar, förbrukning) får plats i vilken som
helst av de här. Tabellerna skapas av agenten själv vid första körningen.

| `MEJL_DATABAS` | Inställning | Passar när |
|---|---|---|
| `d1` (standard när `MEJL_D1_DATABASE_ID` finns) | `MEJL_D1_DATABASE_ID`, `CLOUDFLARE_ACCOUNT_ID`, `MEJL_CLOUDFLARE_API_TOKEN` | Ni redan har Cloudflare. Gratis för en vanlig brevlåda |
| `mysql` eller `mariadb` | secret `MEJL_DATABAS_URL` = `mysql://användare:lösenord@server:3306/databas` | Ni har ett webbhotell med MySQL eller MariaDB, till exempel Oderland eller Inleed |
| `postgres` | secret `MEJL_DATABAS_URL` = `postgres://användare:lösenord@server:5432/databas` | Ni har Postgres, till exempel hos en molnleverantör inom EU |
| `sqlserver` | secret `MEJL_DATABAS_URL` = `sqlserver://användare:lösenord@server:1433/databas` | Ni har Microsoft SQL Server eller Azure SQL (välj en region inom EU) |
| `fil` (standard annars) | `MEJL_DB` (`.mejl.sqlite`) | Bara på egen server. På GitHub försvinner filen efter varje körning |

- Anslutningen till MySQL, Postgres och SQL Server krypteras alltid, och certifikatet
  kontrolleras utom mot `localhost`. Har servern inget giltigt certifikat: `MEJL_DATABAS_TLS` =
  `av` (bara inom ett eget nätverk).
- SQL Server söker i arkivet med `LIKE` och rangordnar efter hur många ord som träffar, eftersom
  fulltextsökning inte finns på alla servrar. Det räcker för några tiotusen mejl men hittar
  något sämre än de andra databasernas sökning. Databasen bör ha sortering
  `Finnish_Swedish_100_CI_AS` så att å, ä och ö jämförs rätt.
- Databasen måste gå att nå utifrån när agenten körs på GitHub. Många webbhotell släpper bara in
  vissa adresser: tillåt fjärråtkomst för användaren (i cPanel: Remote MySQL, `%`), eller kör
  agenten på en egen server i stället.
- Använd en egen databasanvändare med rätt bara till agentens databas.
- Utlösaren och adminsidan (nedan) finns bara med D1. Med en annan databas sköter cron på en
  egen server tiderna i stället.
- Sökningen på innebörd fungerar med alla databaser: `MEJL_VEKTOR` = `openai` eller `mistral`
  använder samma nyckel som AI-tjänsten och ingen Cloudflare.
- Att byta databas flyttar inte arkivet. Kör `importera` igen mot den nya databasen; lärdomarna
  börjar då om.

## Kurser från CogWork (dans.se)

Har verksamheten sina kurser i CogWork (dans.se, idrott.se eller minaaktiviteter.se): sätt
variabeln `COGWORK_ORG` till organisationens namn (det som står efter `org=` i adresserna).
Agenten hämtar då kurslistan vid varje körning, med tider, priser, om det går att boka och hur
många platser som finns kvar. Bara den publika listan: inga deltagare eller bokningar.

- `COGWORK_PORTAL`: `dans.se` (standard), `idrott.se` eller `minaaktiviteter.se`.
- Secret `COGWORK_PW`: bara om ni har kurser som inte visas publikt.

## Sökning på innebörd

Agenten letar tidigare svar med ordsökning. Med `MEJL_VEKTOR` påslagen hittar den också frågor
som betyder samma sak med andra ord ("få pengarna tillbaka" och "återbetalning"). Varje
kundfråga får en vektor, som sparas i agentens databas. Arkivet indexeras 400 frågor per körning
tills allt är klart.

| `MEJL_VEKTOR` | Modell | Behöver |
|---|---|---|
| `på` eller `cloudflare` | Cloudflare Workers AI, `bge-m3` | Cloudflare-nyckeln med **Workers AI: Read**. Gratiskvot per dygn räcker för några tusen frågor |
| `openai` | `text-embedding-3-small` | `OPENAI_API_KEY` |
| `mistral` | `mistral-embed` | `MISTRAL_API_KEY` |

- Byts modellen tas de gamla vektorerna bort och arkivet indexeras om.
- Kör läget `kontroll` efteråt.
- Kör `provbank` före och efter för att se om svaren blev bättre.

## Flera brevlådor

En installation kan sköta flera brevlådor. Varje brevlåda får en mapp under `brevlador/`:

```
brevlador/info/brevlada.json
brevlador/info/kunskap/verksamhet.md
brevlador/info/mallar/
brevlador/info/regler.md
brevlador/info/signatur.txt
brevlador/info/kallor.txt
```

`brevlada.json` har inställningarna som annars är variabler:

```json
{ "prefix": "INFO", "aktiv": true, "fran": "Företaget <info@er-doman.se>", "uteslut": "Löner, Ansökningar", "max": 30 }
```

Fälten: `prefix` (obligatoriskt, versaler), `aktiv`, `fran`, `uteslut`, `max`, `utkastmapp`,
`skickatmapp`, `egna`, `rapport_svar`, `spara_dagar`, `vektor`, `cogwork_org`,
`cogwork_portal`. Secrets får prefixet framför:
`INFO_IMAP_HOST`, `INFO_IMAP_USER`, `INFO_IMAP_PASSWORD`, `INFO_D1_DATABASE_ID` och, om
brevlådan har ett eget Cloudflare-konto, `INFO_CLOUDFLARE_API_TOKEN`. `ANTHROPIC_API_KEY` och
`CLOUDFLARE_ACCOUNT_ID` delas. Varje brevlåda har en egen databas.

Utan `brevlador/` är repot självt en brevlåda, med prefixet `MEJL` och variablerna ovan. Fältet
brevlada i Run workflow kör bara en av dem. Högst två körs samtidigt.

## Utlösaren och adminsidan

GitHubs schema hoppar ofta över körningar. Utlösaren är en liten Cloudflare Worker
(`utlosare/`) som startar körningen varje timme inom arbetstiden i svensk tid, också på
sommartid. Den visar också en adminsida med veckans utkast, överhoppade, fel, träffsäkerhet,
kostnad och de senaste körningarna, per brevlåda. Bara antal, aldrig mejl.

1. Skapa en fine-grained token på GitHub (Settings, Developer settings) med bara det här repot
   och **Actions: Read and write**.
2. Fyll i `utlosare/wrangler.toml`: `REPO`, och en `[[d1_databases]]` per brevlåda med en rad i
   `BREVLADOR`. Låt `PA` vara `"false"` tills allt är på plats.
3. Lägg två secrets i workern (i terminalen, eller under Workers, mejlagenten, Settings,
   Variables and Secrets i Cloudflare):
   `npx wrangler secret put GITHUB_TOKEN --config utlosare/wrangler.toml` och
   `npx wrangler secret put NYCKEL --config utlosare/wrangler.toml` (en lång slumpad nyckel för
   adminsidan).
4. Repots `CLOUDFLARE_API_TOKEN` behöver **Workers Scripts: Edit** och **D1: Read**. Kör
   Actions, Utlösaren, Run workflow.
5. Sätt `PA = "true"` och variabeln `MEJL_UTLOSARE` = `true` i repot, båda samtidigt. Då kör
   GitHubs eget schema bara veckorapporten och vakten, så att körningarna inte blir dubbla. Är
   bara den ena satt blir det antingen dubbla körningar eller inga alls.
6. Adminsidan: `https://mejlagenten.<ert-konto>.workers.dev/?nyckel=...`.

**Larm:** stannar en körning lägger flödet ett kort mejl i inkorgen med länken till körningen
(`larm.mjs`), högst ett om dagen för samma fel. Går brevlådan inte att nå kommer larmet inte fram; då mejlar GitHub repots ägare.

**Vakt:** när `MEJL_UTLOSARE` är `true` kontrollerar GitHubs eget schema en gång om dagen
(11.37 vintertid) att utlösaren har startat de senaste körningarna och att någon har lyckats. Har
den inte det, till exempel för att GitHub-tokenen har gått ut, läggs ett mejl i inkorgen med vad som ska göras
(`vakt.mjs`). GitHub mejlar dessutom tokenens ägare innan den går ut.

**Utgiftsgränsen för GitHub Actions:** är den nådd, eller går betalningen inte igenom, startar inga
körningar alls, inte heller larmet och vakten. Då kommer bara GitHubs eget mejl till repots ägare.
Sätt en gräns med marginal under Settings, Billing.

## Köra lokalt

```sh
npm ci
npm test
```

Utan `MEJL_D1_DATABASE_ID` och `MEJL_DATABAS` används en lokal fil, `.mejl.sqlite`. Testerna kör
hela flödet mot en IMAP-server i minnet och en påhittad modell. Databastesterna körs också mot
MySQL, Postgres och SQL Server när `MEJL_TEST_MYSQL_URL`, `MEJL_TEST_POSTGRES_URL` och
`MEJL_TEST_SQLSERVER_URL` är satta.

Att köra agenten på en egen server i stället för GitHub: `docs/egen-server.md`.
