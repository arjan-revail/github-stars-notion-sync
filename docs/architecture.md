# Architectuur — GitHub Repos → Notion sync worker

> Status: ontwerp (v1) · Datum: 2026-07-06
>
> Doorontwikkeling van de bestaande stars-sync naar een configureerbare
> repo-sync: **starred repos + organisatie-repos**, aangestuurd door een
> config-database in Notion, met een optionele tickets-database per repo.

---

## 1. Het echte probleem (first principles)

De gebruiker wil **één doorzoekbare plek in Notion met alle repositories die
ertoe doen** — met volledige metadata als database-properties en de README als
pagina-body — zodat mensen én Notion AI agents erop kunnen bouwen (views,
tickets, prompts als "unstar alle archived repos").

Daaruit volgen logisch deze eisen:

1. **Eén pagina per repo** met alle metadata als properties; README als body.
2. **Meerdere bronnen**: niet alleen starred repos, ook repos van de
   organisatie(s). Welke bronnen actief zijn moet de gebruiker *in Notion*
   kunnen beheren, zonder redeploy.
3. **Tickets per repo**: een tickets-database gekoppeld aan de repo-database.
   PR's linken automatisch aan tickets via Notion's unique-ID feature — dat is
   een **native Notion-feature** en hoort dus *niet* in de workerlogica.
4. **Betrouwbaar en herhaalbaar**: dagelijkse sync, idempotent, zelfherstellend
   bij Notion-edge-storingen.

Wat er expliciet **niet** in zit (getoetste aannames):

- Geen PR/issue-sync in de worker — Notion's GitHub-integratie + unique ID
  dekt de PR↔ticket-link al.
- Geen tweerichtingssync van repo-metadata — GitHub is de source of truth
  voor metadata; Notion is de source of truth voor gebruikersnotities
  (onder de README) en tickets.
- Geen realtime sync — dagelijks (configureerbaar `5m`…`7d`) is voldoende;
  Workers hebben geen webhook-triggers, dus polling is de enige optie.

## 2. Notion Workers — capability-analyse

> ⚠️ `developers.notion.com` is vanuit deze omgeving geblokkeerd door de
> netwerkpolicy (CONNECT 403). Deze analyse is gebaseerd op de werkende
> worker in deze repo, de vastgelegde lessen in
> [`tasks/lessons.md`](../tasks/lessons.md) en de regels in
> [`.claude/rules/`](../.claude/rules/) — die samen de docs-kennis al
> operationeel bevatten.

| Capability | Wat het biedt | Relevantie voor dit ontwerp |
|---|---|---|
| `worker.sync` | Geplande syncs (`5m`…`7d`), `incremental`/`replace` modes, state-object tussen runs, `hasMore`-chaining voor gepagineerd werk | De delta-motor. Eén GitHub-pagina per invocatie houdt responses onder de parse-limiet van het framework. |
| `worker.database` (managed) | Framework-beheerde DB, vereist door `worker.sync` | **Alleen** voor de audit-DB (`syncRuns`). Managed-sync selects zijn closed-vocab (droppen onbekende waarden stil), kunnen geen markdown-body hosten, en schema-wijzigingen migreren de data source. Daarom géén data-writes via `changes[]`. |
| Directe Notion REST API | `POST /v1/pages` met `markdown` body-param (versie `2026-03-11`), auto-grow van select/multi-select opties bij schrijven, Views API | Het data-schrijfpad. Setup maakt de user-owned DB's; de worker schrijft er rechtstreeks in met `NOTION_API_TOKEN`. |
| `worker.tool` | RPC-endpoints die een Notion AI agent kan aanroepen, met `j.object`-inputschema | Bestaand: `star_repo` / `unstar_repo`. Uitbreidbaar zonder de sync te raken. |
| `worker.oauth` | OAuth-flow + tokenbeheer (`accessToken()`) | GitHub-auth voor sync én tools, één grant. |
| `worker.pacer` | Rate limiting (nu 5 req/s) | Beschermt tegen GitHub's stille, punitieve secondary rate limits. Eén pacer voor alle GitHub-verkeer. |
| `ntn` CLI | Deploy, env vars, OAuth-start, run-logs | Geen eigen infra of cron nodig. |
| Beperkingen | Geen webhooks/push-triggers; `POST /v1/pages` heeft geen idempotency (edge-504 → duplicaat); response-parse-limiet per invocatie | Polling + `hasMore`-chaining; `archiveDuplicates` na elke create; bounded page size. |

## 3. Architectuuroverzicht

```mermaid
flowchart LR
    subgraph GitHub
        GH1["GET /user/starred"]
        GH2["GET /orgs/{org}/repos"]
        GH3["repo detail + languages + README"]
    end

    subgraph Worker["Notion Worker (dagelijks)"]
        CFG["1. lees Sync Config DB"]
        SRC["2. SourceProvider per actieve bron"]
        UP["3. upsertRepoRow (idempotent)"]
        AUD["4. audit-rij per run"]
    end

    subgraph Notion["Notion (user-owned, via directe REST API)"]
        CDB[("⚙️ Sync Config DB")]
        RDB[("📦 GitHub Repos DB<br/>properties = metadata<br/>body = README")]
        TDB[("🎫 Tickets DB<br/>unique ID + relation → repo")]
        ADB[("📋 Sync Runs DB (managed)")]
    end

    CDB --> CFG
    CFG --> SRC
    GH1 --> SRC
    GH2 --> SRC
    SRC --> GH3 --> UP --> RDB
    AUD --> ADB
    RDB <-.relation (dual property).-> TDB
    TDB -.PR-autolink via unique ID = native Notion.-> TDB
```

**Verantwoordelijkheden (separation of concerns):**

| Onderdeel | Eén verantwoordelijkheid |
|---|---|
| `scripts/setup.ts` | Eenmalig aanmaken: Repos DB, Config DB (met seed-rijen), optioneel Tickets DB + relation, worker-deploy, OAuth |
| Sync Config DB | *Wat* er gesynchroniseerd wordt (bronnen + filters) — beheerd door de gebruiker in Notion |
| Worker sync | *Hoe/wanneer*: bronnen uitlezen, delta bepalen, upserten, audit schrijven |
| `SourceProvider` | Eén bron kunnen oplijsten (starred, org) achter één interface |
| `upsertRepoRow` | Eén repo idempotent in Notion krijgen (bestaand, ongewijzigd) |
| Tickets DB | Ticketbeheer; PR-link is native Notion — **nul workerlogica** |
| Sync Runs DB | Audit per run (bestaand) |

## 4. Datamodel

### 4.1 Sync Config DB (nieuw, user-owned)

Eén rij per sync-bron. Setup seedt `Starred` (enabled) en vraagt optioneel
org-namen. Nieuwe bron toevoegen = rij toevoegen in Notion, geen redeploy.

| Property | Type | Betekenis |
|---|---|---|
| `Source` | title | Weergavenaam, bv. `Starred`, `Org: acme` |
| `Type` | select (closed): `Starred`, `Organization` | Bepaalt de provider |
| `Org` | rich_text | Org-login; alleen bij `Organization` |
| `Enabled` | checkbox | Bron aan/uit |
| `Include Forks` | checkbox | Filter (default uit voor org, n.v.t. voor starred) |
| `Include Archived` | checkbox | Filter (default aan) |
| `Last Synced` | date | Door de worker teruggeschreven — feedback in Notion zelf |

**Validatie (fail fast):** de worker leest deze DB aan het begin van elke run.
Onbereikbaar, leeg, of een `Organization`-rij zonder `Org` → de run faalt
direct met een duidelijke fout in de audit-rij en `runs logs`, vóórdat er ook
maar één GitHub-call gedaan is.

### 4.2 GitHub Repos DB (bestaande `GitHub Stars` DB, uitgebreid)

Bestaand schema ([`src/repos-schema.ts`](../src/repos-schema.ts)) blijft; drie
toevoegingen:

| Property | Type | Waarom |
|---|---|---|
| `Source` | multi_select (auto-grow) | Een repo kan in méérdere bronnen zitten (starred én org). Bij update worden bestaande waarden **gemerged**, niet overschreven. |
| `Pushed At` | date | Delta-signaal + nuttige sorteersleutel voor org-repos |
| `Visibility` | select: `Public`/`Private` | Relevant zodra org-sync privérepos meeneemt |

Ongewijzigde invarianten:

- **Primary key** blijft `ID` (`owner/repo`, rich_text) — dedup-sleutel voor
  upsert én `archiveDuplicates`.
- **Body = README**, herschreven relative URLs, getrunceerd op max bytes.
  Bestaande rijen krijgen alleen een property-refresh; de body wordt nooit
  herschreven (gebruikersnotities onder de README blijven staan).
- Auto-grow selects (`Owner`, `Languages`, `Topics`, …) via de directe API.

### 4.3 Tickets DB (nieuw, optioneel, user-owned)

Setup biedt twee routes: **aanmaken** (template hieronder) of **koppelen**
(bestaande DB alleen de relation-property geven).

| Property | Type | Betekenis |
|---|---|---|
| `Ticket` | title | Titel |
| `ID` | unique_id (prefix, bv. `TICK`) | **Dit is de sleutel voor Notion's native PR-autolink**: PR-branch/titel bevat `TICK-123` → Notion's GitHub-integratie linkt de PR aan het ticket. Geen workerlogica. |
| `Repo` | relation → Repos DB (dual property) | Ticket ↔ repo; de repo-pagina toont automatisch zijn tickets via de dual property |
| `Status` | status | Notion-native status |
| `PR's` | — | Komt van Notion's GitHub-integratie zelf |

De worker leest of schrijft deze DB **nooit** — losse koppeling: het contract
is uitsluitend de relation-property die setup eenmalig aanlegt.

### 4.4 Sync Runs DB (bestaand, managed)

Ongewijzigd, met één verrijking: de audit-rij en body vermelden counts
**per bron** (`Starred: 3 nieuw · Org acme: 12 bijgewerkt, 1 fout`).

## 5. Sync-flow en state

### 5.1 SourceProvider-interface (open/closed)

Nieuwe bronsoorten (eigen repos, watched, topic-based) zijn later één nieuwe
provider — de kern van de sync-loop wijzigt niet.

```ts
interface SourceProvider {
	key: string; // "starred" | "org:acme" — ook de Source multi_select-waarde
	listPage(page: number, perPage: number, opts: GitHubClientOptions):
		Promise<{ items: RepoRef[]; hasNextPage: boolean }>;
	/** true → rest van de (gesorteerde) lijst is al gesynchroniseerd */
	deltaStop?(item: RepoRef, cursor: SourceCursor): boolean;
}
```

### 5.2 Delta-strategie per bron — bewust verschillend

| Bron | Strategie | Waarom (first principles) |
|---|---|---|
| Starred | Cursor op `starred_at` (`sort=created desc`, early-stop) — **bestaand gedrag** | De starred-lijst is append-mostly en betrouwbaar sorteerbaar op het cursor­veld. Lijsten kunnen duizenden repos bevatten; een volledige walk per dag is verspilling. |
| Organization | **Volledige walk per run** (`GET /orgs/{org}/repos`, gepagineerd, één pagina per invocatie) | Er bestaat géén betrouwbare delta-cursor: metadata (stars, topics, description) wijzigt zonder push, dus een `pushed_at`-cursor mist wijzigingen. Org-lijsten zijn klein (tientallen–honderden). Volledige walk is simpeler, zelfherstellend en vangt ook metadata-drift — KISS wint van een lekke optimalisatie. |

De cursorkeuze volgt dus uit de semantiek van de bron, niet uit één opgelegd
patroon. Bijkomend voordeel: de org-walk ververst en passant verouderde
metadata van repos die ook starred zijn.

### 5.3 Invocatie-flow

Elke invocatie verwerkt **één GitHub-pagina van één bron** (bounded onder de
parse-limiet van het framework); `hasMore`-chaining loopt eerst de pagina's
van een bron af en daarna de volgende bron.

```
1. assertEnv()                      → fail fast op ontbrekende env
2. lees + valideer Sync Config DB   → fail fast op ongeldige config
3. bepaal actieve bron + pagina uit state (werk-queue van enabled bronnen)
4. provider.listPage(...)           → filter (forks/archived) → per item:
     fetchFullRepo → upsertRepoRow (Source-merge) → tel per bron
5. schrijf audit-rij; bij laatste pagina van een bron: Last Synced → config-rij
6. return { hasMore, nextState }
```

State-vorm (vervangt de huidige platte `DeltaState`):

```ts
interface SyncState {
	queue?: string[];                            // resterende bron-keys deze cyclus
	current?: { key: string; page: number };     // actieve bron + pagina
	cursors: Record<string, { lastStarredAt?: string; cycleNewest?: string }>;
}
```

Een bron die tussentijds in Notion wordt uitgezet valt bij de volgende run
gewoon uit de queue — config wordt per run opnieuw gelezen.

### 5.4 Idempotentie en foutafhandeling (bestaand, ongewijzigd)

- Upsert op `ID` + `archiveDuplicates` na elke create → herhaald draaien en
  edge-504-duplicaten zijn veilig.
- Per-repo-fouten worden geteld en gelogd (audit-body + `console.error`);
  één kapotte repo breekt nooit de run.
- GitHub-client: 3 pogingen, backoff, `Retry-After`, 15s timeout, 5 req/s
  pacer. Notion-create: retry op 5xx/408/429.

### 5.5 Auth-scopes — expliciete keuze

| Behoefte | Scope |
|---|---|
| Starred lezen + publieke org-repos | `read:user public_repo` (huidig) — **default** |
| Ook privé org-repos syncen | `repo` — opt-in tijdens setup, met expliciete waarschuwing: dit is volledige repo read/write |

Setup vraagt dit één keer; scope-wijziging = `ntn workers oauth start
githubAuth` opnieuw (bestaande, gedocumenteerde flow).

## 6. Extra ideeën (gevraagd)

**Aanbevolen voor v1:**

1. **`sync_repo` tool** — agent-aanroepbaar "sync deze repo nu"
   (`owner/repo`): hergebruikt `fetchFullRepo` + `upsertRepoRow`. Handig na
   het aanmaken van een ticket voor een repo die nog niet in de DB staat, en
   triviaal te bouwen op de bestaande tool-registratie.
2. **`Last Synced` feedback in de Config DB** (zit in het ontwerp hierboven)
   — de gebruiker ziet in Notion zelf of een bron loopt, zonder CLI.
3. **Config-views**: setup maakt in de Repos DB een extra view per org-bron
   (filter op `Source`), naast de bestaande All/Active/Archived/By Owner/By
   Language.

**Later (bewust uitgesteld — YAGNI tot iemand het mist):**

4. **Stale-markering**: repo verdwenen uit álle bronnen (ge-unstarred,
   verwijderd uit org) → checkbox `Removed` + view, i.p.v. verwijderen.
   Vereist een volledige-cyclus-administratie; de org-walk levert de helft
   gratis, de starred-kant heeft een periodieke volledige walk nodig.
5. **Wekelijkse metadata-refresh voor starred repos** — sterrenaantallen
   verouderen; een aparte trage cyclus (of gewoon periodiek `npm run
   backfill`) lost dat op.
6. **Release-tracking**: `Latest Release` property + eventueel een aparte
   releases-DB. Pas als er een concrete use-case is.
7. **Topics/language als extra bronfilter** in de Config DB (bv. alleen
   org-repos met topic `production`).

**Geen worker nodig (native Notion):** PR↔ticket-autolink (unique ID),
ticket-workflows, dashboards — allemaal Notion-features op de DB's die dit
ontwerp neerzet. Ook het beheren van de config kan een Notion AI agent al
(het is een gewone database).

## 7. Toetsing aan de leidende principes

| Principe | Hoe het ontwerp voldoet |
|---|---|
| **First principles** | Probleem los van oplossing benoemd (§1); aannames expliciet getoetst (geen PR-sync, geen tweerichting, polling volstaat); delta-strategie per bron beredeneerd i.p.v. één patroon opgelegd (§5.2). |
| **KISS** | Config = één Notion-DB met één rij per bron; org-delta = volledige walk i.p.v. een lekke cursor; tickets-koppeling = één relation-property; PR-link = native feature, nul code. Weggelaten: webhooks, tweerichtingssync, aparte config-tool. |
| **Separation of concerns / SRP** | Tabel in §3: setup maakt, config bepaalt *wat*, worker bepaalt *hoe*, provider lijst één bron, upsert schrijft één repo, tickets-DB kent de worker niet. |
| **DRY / single source of truth** | Schema's op één plek (`repos-schema.ts` + nieuw `config-schema.ts`); `NOTION_VERSION` één export; één GitHub-client met één pacer; config leeft alléén in Notion (geen env-var-duplicaat); GitHub is source of truth voor metadata, Notion voor notities/tickets. |
| **Loose coupling, high cohesion** | Worker ↔ tickets: alleen een relation-property. Worker ↔ config: alleen het DB-schema als contract. Providers achter één interface. |
| **Abstractie & encapsulatie** | `SourceProvider` verbergt bron-specifieke paginering/cursors; `upsertRepoRow` verbergt dedup/retry/markdown; `github.ts` verbergt retry/pacing. |
| **Idempotentie** | Upsert op `ID`, `archiveDuplicates`, property-refresh zonder body-rewrite, herstartbare `hasMore`-chaining, Source-merge i.p.v. overschrijven. |
| **Fail fast** | Env-check + config-validatie vóór de eerste GitHub-call; `Organization`-rij zonder `Org` faalt de run direct met een leesbare fout. |
| **Open/closed** | Nieuwe bronsoort = nieuwe provider; nieuwe property = één regel in `SCHEMA` + één helper-call ([bestaand recept](../.claude/rules/tasks.md)); nieuwe tool raakt de sync niet. |
| **Standaardisatie** | Volgt de bestaande conventies van deze repo (file layout, tabs, direct-API-pad, pacer, audit-rij) en het bestaande setup-wizard-patroon. |

## 8. Niet-functionele eisen

**Onderhoudbaarheid** — Het ontwerp voegt drie nieuwe bestanden toe binnen de
bestaande lay-out (`src/config.ts` config-reader + validatie,
`src/sources.ts` providers, `src/config-schema.ts` Config-DB-schema); al het
bestaande upsert-/GitHub-/markdown-werk wordt ongewijzigd hergebruikt. Config
wijzigen vereist geen redeploy. Gates blijven `npm run check` + `npm test`
(providers en config-validatie zijn fixture-testbaar zonder netwerk).

**Schaalbaarheid & performance** — Elke invocatie is bounded (één pagina,
`GITHUB_PER_PAGE` ≤ 100) → geen parse-limiet- of timeout-risico, hoeveel
bronnen er ook bijkomen. GitHub-verkeer is gepacet op 5 req/s (~3 calls per
repo → ±100 repos/minuut, ruim binnen dagbudget zelfs voor duizenden repos).
README's worden getrunceerd op `GITHUB_README_MAX_BYTES`. Grootste kostenpost
is de dagelijkse org-walk; bij org-lijsten van duizenden repos is de
uitwijkroute een `pushed_at`-cursor + wekelijkse volledige walk (bewust nog
niet gebouwd).

## 9. Fasering

| Fase | Inhoud | Resultaat |
|---|---|---|
| 1 | Config-DB (schema + setup-seed) en config-reader in de worker; starred-sync draait via config | Functionele pariteit met nu, maar aan/uit-schakelbaar in Notion |
| 2 | `SourceProvider`-refactor + org-provider; `Source`/`Pushed At`/`Visibility` properties; per-bron state en audit-counts | Org-repos syncen mee |
| 3 | Tickets-DB in de setup-wizard (aanmaken of koppelen) + relation | Tickets per repo; PR-autolink werkt out-of-the-box |
| 4 | `sync_repo` tool, per-org views, `Last Synced` feedback | Kwaliteit-van-leven |

Elke fase is los deploybaar en achterwaarts compatibel; schema-uitbreiding op
een bestaande live DB volgt het bestaande recept in
[`.claude/rules/tasks.md`](../.claude/rules/tasks.md).
